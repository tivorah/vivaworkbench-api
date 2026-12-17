/**
 * Builds one business's export as a stream of ZIP bytes, reading the database a page at a time.
 *
 * The organisation id comes from the caller (the export request row) and is bound as $1 in every statement, through
 * the scopes in catalogue.ts. Files are read one at a time, so memory use stays at about one file plus one page of rows.
 */
import type postgres from "postgres";
import { alreadyCompressed, csvLine, customExports, exportableColumns, fileExports, identifier, scopeClause, tableExports } from "./catalogue.js";
import { ZipWriter } from "./zip.js";

type Sql = postgres.Sql<Record<string, unknown>>;
type Row = Record<string, unknown>;

const PAGE = 500;
const FIRST_ID = "00000000-0000-0000-0000-000000000000";

export interface ExportOptions { includeFiles: boolean; now?: Date }
export interface ExportSummary { files: Array<{ name: string; rows: number; about: string }>; uploads: number; uploadBytes: number }

async function tableColumns(sql: Sql, table: string) {
  const rows = await sql`select column_name, data_type from information_schema.columns where table_schema = current_schema() and table_name = ${table} order by ordinal_position`;
  return rows.map((row) => ({ name: String(row.column_name), type: String(row.data_type) }));
}

/** Every row a scope allows, a page at a time: by id where the table has one, otherwise all at once (small settings tables). */
async function* scopedRows(sql: Sql, table: string, select: string[], where: string, organisationId: string, hasId: boolean): AsyncGenerator<Row[]> {
  const list = select.map(identifier).join(", ");
  if (!hasId) {
    yield await sql.unsafe(`select ${list} from ${identifier(table)} where ${where} order by 1`, [organisationId]) as Row[];
    return;
  }
  let after = FIRST_ID;
  for (;;) {
    const rows = await sql.unsafe(`select ${list} from ${identifier(table)} where ${where} and "id" > $2 order by "id" limit ${PAGE}`, [organisationId, after]) as Row[];
    if (rows.length) yield rows;
    if (rows.length < PAGE) return;
    after = String(rows[rows.length - 1]!.id);
  }
}

/** Dates (no time) come back from the driver as midnight UTC; the CSV shows them as the day they are. */
function formatter(columns: Array<{ name: string; type: string }>, select: string[]) {
  const dateColumns = new Set(columns.filter((column) => column.type === "date").map((column) => column.name));
  return (row: Row) => select.map((name) => {
    const value = row[name];
    return dateColumns.has(name) && value instanceof Date ? value.toISOString().slice(0, 10) : value;
  });
}

async function teamRows(sql: Sql, organisationId: string) {
  return await sql`
    select u.id as user_id, u.first_name, u.last_name, u.email, m.role::text as role, r.name as custom_role, coalesce(m.status, 'active') as status,
      m.created_at as joined_at, u.last_login_at, u.is_active as sign_in_active
    from memberships m join users u on u.id = m.user_id left join organisation_roles r on r.id = m.custom_role_id and r.organisation_id = m.organisation_id
    where m.organisation_id = ${organisationId}
    order by u.last_name, u.first_name` as Row[];
}

/**
 * The export as ZIP bytes. `summary` is filled in as it goes and is complete when the generator finishes.
 */
export async function* buildExport(sql: Sql, organisationId: string, options: ExportOptions, summary: ExportSummary = { files: [], uploads: 0, uploadBytes: 0 }): AsyncGenerator<Buffer> {
  const now = options.now ?? new Date();
  const zip = new ZipWriter(now);
  const [organisation] = await sql`select name from organisations where id = ${organisationId}`;
  if (!organisation) throw new Error("EXPORT_ORGANISATION_MISSING");

  for (const spec of customExports) {
    const rows = await teamRows(sql, organisationId);
    const header = ["user_id", "first_name", "last_name", "email", "role", "custom_role", "status", "joined_at", "last_login_at", "sign_in_active"];
    async function* lines() {
      yield Buffer.from(`﻿${csvLine(header)}`, "utf8");
      for (const row of rows) yield Buffer.from(csvLine(header.map((name) => row[name])), "utf8");
    }
    yield* zip.stream(`${spec.file}.csv`, lines());
    summary.files.push({ name: `${spec.file}.csv`, rows: rows.length, about: spec.about });
  }

  for (const spec of tableExports) {
    const columns = await tableColumns(sql, spec.table);
    // A table this database does not have yet (an update not applied) is skipped rather than failing the whole export.
    if (!columns.length) continue;
    const select = exportableColumns(spec, columns);
    const hasId = columns.some((column) => column.name === "id");
    const format = formatter(columns, select);
    let count = 0;
    async function* lines() {
      yield Buffer.from(`﻿${csvLine(select)}`, "utf8");
      for await (const page of scopedRows(sql, spec.table, select, scopeClause(spec), organisationId, hasId)) {
        count += page.length;
        yield Buffer.from(page.map((row) => csvLine(format(row))).join(""), "utf8");
      }
    }
    yield* zip.stream(`${spec.file}.csv`, lines());
    summary.files.push({ name: `${spec.file}.csv`, rows: count, about: spec.about });
  }

  if (options.includeFiles) {
    for (const spec of fileExports) {
      const columns = await tableColumns(sql, spec.table);
      if (!columns.some((column) => column.name === spec.content)) continue;
      const hasId = columns.some((column) => column.name === "id");
      const key = hasId ? "id" : spec.columns[0]!;
      // First the list (no bytes), then each file on its own, still scoped to the organisation.
      const where = `"organisation_id" = $1 and ${identifier(spec.content)} is not null`;
      const select = [...new Set([key, ...spec.columns])];
      for await (const page of scopedRows(sql, spec.table, select, where, organisationId, hasId)) {
        for (const row of page) {
          const [found] = await sql.unsafe(`select ${identifier(spec.content)} as content from ${identifier(spec.table)} where "organisation_id" = $1 and ${identifier(key)} = $2`, [organisationId, String(row[key])]) as Row[];
          const content = found?.content;
          if (!(content instanceof Uint8Array)) continue;
          const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
          yield* zip.file(`files/${spec.folder}/${spec.path(row)}`, bytes, { compress: !alreadyCompressed(spec.contentType(row)) });
          summary.uploads += 1;
          summary.uploadBytes += bytes.length;
        }
      }
    }
  }

  yield* zip.file("README.txt", Buffer.from(readme(String(organisation.name), now, summary, options.includeFiles), "utf8"));
  yield* zip.finish();
}

export function readme(organisation: string, now: Date, summary: ExportSummary, includeFiles: boolean) {
  const width = Math.max(...summary.files.map((file) => file.name.length), 10);
  return [
    `VivaWorkbench data export`,
    `Business: ${organisation}`,
    `Created: ${now.toISOString()} (UTC)`,
    ``,
    `This is a copy of the records your business keeps in VivaWorkbench, as it stood when the download started.`,
    `Each .csv file opens in Excel, Numbers or Google Sheets. Every row has an id; columns ending in _id point to a row`,
    `in another file (participant_id to participants.csv, employee_id to employees.csv, and so on).`,
    ``,
    `About the format`,
    `- Text is UTF-8. Times are ISO 8601 in UTC (2026-03-01T22:30:00.000Z); dates without a time are YYYY-MM-DD.`,
    `- A cell that would start with = + - or @ has a ' in front, so a spreadsheet does not run it as a formula.`,
    `- Lists are separated by "; ". Structured values are JSON.`,
    ``,
    `Files (rows)`,
    ...summary.files.map((file) => `  ${file.name.padEnd(width)}  ${String(file.rows).padStart(7)}  ${file.about}`),
    ``,
    includeFiles
      ? `Uploaded files: ${summary.uploads} file${summary.uploads === 1 ? "" : "s"} in the files/ folder. ${fileExports.map((spec) => `files/${spec.folder}: ${spec.about}`).join(" ")}`
      : `Uploaded files were not included in this export. Ask for a new export with "Include uploaded files" switched on to get them.`,
    ``,
    `Not included`,
    `- Passwords, sign-in codes, invitation links and other sign-in secrets.`,
    `- Connections to other services (Xero, email inboxes, Facebook) and their access keys; card and payment details.`,
    `- Items in Recently deleted, AI usage metering and your VivaWorkbench subscription.`,
    ``,
    `This export holds personal and health information about participants and staff. Keep it somewhere secure and`,
    `delete copies you no longer need.`,
    ``,
  ].join("\r\n");
}
