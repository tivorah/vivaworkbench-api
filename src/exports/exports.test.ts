import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { crc32, inflateRawSync } from "node:zlib";
import { buildApp } from "../app.js";
import { createDatabaseClient } from "../db/connection.js";
import { MemoryRepository } from "../repositories/index.js";
import { buildExport } from "./build.js";
import { csvValue, customExports, exportableColumns, fileExports, scopeClause, tableExports } from "./catalogue.js";
import { createDataExportStore, MAX_DOWNLOADS, readExportLink, signExportLink } from "./store.js";
import { ZipWriter, safeEntryName } from "./zip.js";

/** Reads a ZIP the way an unzip tool does: from the central directory, checking every checksum. */
export function unzip(archive: Buffer) {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, "end of central directory found");
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  for (let index = 0; index < count; index += 1) {
    assert.equal(archive.readUInt32LE(at), 0x02014b50);
    const method = archive.readUInt16LE(at + 10);
    const crc = archive.readUInt32LE(at + 16);
    const compressed = archive.readUInt32LE(at + 20);
    const size = archive.readUInt32LE(at + 24);
    const nameLength = archive.readUInt16LE(at + 28);
    const extraLength = archive.readUInt16LE(at + 30);
    const commentLength = archive.readUInt16LE(at + 32);
    const local = archive.readUInt32LE(at + 42);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    assert.equal(archive.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const raw = archive.subarray(start, start + compressed);
    const content = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    assert.equal(content.length, size, `${name} size`);
    assert.equal(crc32(content) >>> 0, crc >>> 0, `${name} checksum`);
    files.set(name, content);
    at += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

async function collect(source: AsyncIterable<Buffer> | Iterable<Buffer>) {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test("exports: the ZIP writer produces an archive any unzip tool can read", async () => {
  const zip = new ZipWriter(new Date("2026-12-18T10:00:00Z"));
  async function* csv() { yield Buffer.from("a,b\r\n"); for (let row = 0; row < 2000; row += 1) yield Buffer.from(`${row},ünïcode ${row}\r\n`); }
  const picture = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const archive = await collect((async function* () {
    yield* zip.stream("people.csv", csv());
    yield* zip.file("files/a/../picture.png", picture, { compress: false });
    yield* zip.file("README.txt", Buffer.from("hello ".repeat(500)));
    yield* zip.stream("empty.csv", (async function* () { /* nothing */ })());
    yield* zip.finish();
  })());
  assert.equal(zip.bytesWritten, archive.length);
  const files = unzip(archive);
  assert.deepEqual([...files.keys()], ["people.csv", "files/a/_/picture.png", "README.txt", "empty.csv"]);
  assert.match(files.get("people.csv")!.toString("utf8"), /1999,ünïcode 1999\r\n$/);
  assert.deepEqual(files.get("files/a/_/picture.png"), picture);
  assert.equal(files.get("empty.csv")!.length, 0);
  assert.equal(safeEntryName("/../../etc/passwd"), "_/_/etc/passwd");
});

test("exports: CSV cells are quoted and never run as formulas", () => {
  assert.equal(csvValue("=HYPERLINK(\"x\")"), `"'=HYPERLINK(""x"")"`);
  assert.equal(csvValue("+61 400"), "'+61 400");
  assert.equal(csvValue("@sum"), "'@sum");
  assert.equal(csvValue("line\nbreak"), "\"line\nbreak\"");
  assert.equal(csvValue(null), "");
  assert.equal(csvValue(true), "true");
  assert.equal(csvValue(new Date("2026-01-02T03:04:05Z")), "2026-01-02T03:04:05.000Z");
  assert.equal(csvValue(["a", "b"]), "a; b");
  assert.equal(csvValue({ a: 1 }), "\"{\"\"a\"\":1}\"");
});

test("exports: secrets and binary columns are never selected, and credential tables are not exported", () => {
  const columns = ["id", "organisation_id", "token", "token_hash", "code_hash", "password_hash", "access_token_encrypted", "refresh_token_encrypted", "sealed_session", "stripe_customer_id", "google_key", "content", "audio", "name", "payment_details"]
    .map((name) => ({ name, type: name === "content" || name === "audio" ? "bytea" : "text" }));
  assert.deepEqual(exportableColumns({}, columns), ["id", "organisation_id", "name", "payment_details"]);
  assert.deepEqual(exportableColumns({ exclude: ["name"] }, columns), ["id", "organisation_id", "payment_details"]);

  const exported = new Set([...tableExports.map((spec) => spec.table), ...fileExports.map((spec) => spec.table)]);
  for (const table of ["users", "auth_users", "auth_accounts", "auth_sessions", "auth_verifications", "mailboxes", "integration_connections", "meta_connections", "sign_in_challenges", "sign_in_holds", "sign_in_merges", "worker_link_codes", "worker_access_codes", "user_security", "api_rate_limits", "subscriptions", "ai_usage_settings", "data_exports"]) {
    assert.equal(exported.has(table), false, `${table} must not be exported`);
  }
  // Every table is read through an organisation scope with the organisation as $1, and nothing else.
  for (const spec of tableExports) {
    const where = scopeClause(spec);
    assert.match(where, /\$1/, spec.table);
    assert.doesNotMatch(where, /\$[2-9]/, spec.table);
    if (spec.scope.kind === "parent") assert.match(where, /where "organisation_id" = \$1\)$/);
  }
  const names = [...tableExports.map((spec) => spec.file), ...customExports.map((spec) => spec.file)];
  assert.equal(new Set(names).size, names.length, "file names are unique");
});

test("exports: download links are signed, bound to one export and run out", () => {
  const id = randomUUID();
  const later = new Date(Date.now() + 60_000);
  const link = signExportLink(id, later);
  assert.equal(readExportLink(link), id);
  const [, expiry, signature] = link.split(".");
  assert.equal(readExportLink(`${randomUUID()}.${expiry}.${signature}`), undefined, "another export id");
  assert.equal(readExportLink(`${id}.${Number(expiry) + 3600}.${signature}`), undefined, "a stretched expiry");
  assert.equal(readExportLink(`${link}x`), undefined, "a changed signature");
  assert.equal(readExportLink(link, new Date(later.getTime() + 1000)), undefined, "after it runs out");
  assert.equal(readExportLink(undefined), undefined);
  assert.equal(readExportLink(["a"]), undefined);
});

test("exports: only an owner may ask, and never without a session", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234", logger: false });
  const registration = await app.inject({ method: "POST", url: "/v1/auth/register", payload: { organisationName: "Export Care", firstName: "Test", lastName: "Owner", email: "export-owner@test.local", password: "SecurePass123!" } });
  const cookie = registration.headers["set-cookie"]?.toString().split(";")[0] ?? "";
  assert.equal((await app.inject({ method: "GET", url: "/v1/data-exports" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/v1/data-exports", payload: {} })).statusCode, 401);
  // The in-memory setup has no database to export from.
  assert.equal((await app.inject({ method: "GET", url: "/v1/data-exports", headers: { cookie } })).statusCode, 503);
  for (const role of ["administrator", "finance_officer", "auditor"] as const) {
    repository.memberships[0]!.role = role;
    const refused = await app.inject({ method: "POST", url: "/v1/data-exports", headers: { cookie }, payload: {} });
    assert.equal(refused.statusCode, 403, role);
    assert.equal(refused.json().error.code, "OWNER_REQUIRED");
  }
  await app.close();
});

/**
 * Against a real database (EXPORT_TEST_DATABASE_URL, a scratch copy: rows are added and removed): two businesses with
 * look-alike records, and an export of one must hold none of the other's rows, files or secrets.
 */
const databaseUrl = process.env.EXPORT_TEST_DATABASE_URL;
test("exports: an export holds one business's records and nothing of another's", { skip: databaseUrl ? false : "set EXPORT_TEST_DATABASE_URL to a scratch database" }, async () => {
  const sql = createDatabaseClient(databaseUrl!, 2, { shared: false });
  const store = createDataExportStore(databaseUrl!);
  const run = randomUUID().slice(0, 8);
  const made: Record<"a" | "b", { org: string; owner: string; participant: string; invoice: string; marker: string; secret: string; file: Buffer }> = {} as never;
  try {
    for (const side of ["a", "b"] as const) {
      const org = randomUUID(); const owner = randomUUID(); const participant = randomUUID(); const invoice = randomUUID();
      const marker = `MARKER-${side.toUpperCase()}-${run}`;
      const secret = `SECRET-${side.toUpperCase()}-${run}`;
      const file = Buffer.from(`%PDF-1.4 file of ${marker}`);
      made[side] = { org, owner, participant, invoice, marker, secret, file };
      await sql`insert into organisations (id, name, slug) values (${org}, ${`Export ${marker}`}, ${`export-${side}-${run}`})`;
      await sql`insert into users (id, email, first_name, last_name, password_hash) values (${owner}, ${`owner-${side}-${run}@test.local`}, ${"Owner"}, ${marker}, ${secret})`;
      await sql`insert into memberships (organisation_id, user_id, role) values (${org}, ${owner}, 'owner')`;
      await sql`insert into participants (id, organisation_id, first_name, last_name, ndis_number) values (${participant}, ${org}, ${"Pat"}, ${marker}, ${"=1+1"})`;
      await sql`insert into invoices (id, organisation_id, reference, payer_name, payer_type, service_period_start, service_period_end, subtotal, total, participant_id)
        values (${invoice}, ${org}, ${`INV-${marker}`}, ${marker}, 'ndia', '2026-11-01', '2026-11-30', 10, 10, ${participant})`;
      await sql`insert into invoice_lines (invoice_id, support_item_number, description, service_date, quantity, unit_amount, line_total) values (${invoice}, '01_011_0107_1_1', ${`Line ${marker}`}, '2026-11-02', 1, 10, 10)`;
      await sql`insert into participant_documents (organisation_id, participant_id, name, category, content_type, size_bytes, content) values (${org}, ${participant}, ${`plan-${marker}.pdf`}, 'plan', 'application/pdf', ${file.length}, ${file})`;
      await sql`insert into lead_sources (organisation_id, kind, name, token, settings) values (${org}, 'web_form', ${`Form ${marker}`}, ${secret}, ${sql.json({ googleKey: secret })})`;
      await sql`insert into invitations (organisation_id, email, role, token_hash, invited_by, expires_at) values (${org}, ${`invitee-${side}-${run}@test.local`}, 'support_worker', ${secret}, ${owner}, now() + interval '1 day')`;
    }

    const files = unzip(await collect(buildExport(sql, made.a.org, { includeFiles: true })));
    const everything = [...files.values()].map((content) => content.toString("utf8")).join("\n");
    assert.ok(everything.includes(made.a.marker), "the business's own records are there");
    for (const leaked of [made.b.marker, made.b.org, made.b.participant, made.b.invoice, made.b.secret, made.a.secret]) assert.equal(everything.includes(leaked), false, `export must not contain ${leaked}`);
    assert.match(files.get("participants.csv")!.toString("utf8"), new RegExp(made.a.marker));
    assert.match(files.get("participants.csv")!.toString("utf8"), /'=1\+1/, "formula-like values are neutralised");
    assert.equal(files.get("invoice-lines.csv")!.toString("utf8").trim().split("\r\n").length, 2, "one line, through its invoice");
    assert.match(files.get("team-members.csv")!.toString("utf8"), new RegExp(`owner-a-${run}@test.local`));
    assert.doesNotMatch(files.get("team-members.csv")!.toString("utf8"), /password/i);
    assert.doesNotMatch(files.get("lead-sources.csv")!.toString("utf8").split("\r\n")[0]!, /token|settings/);
    assert.doesNotMatch(files.get("invitations.csv")!.toString("utf8").split("\r\n")[0]!, /token/);
    const uploads = [...files.keys()].filter((name) => name.startsWith("files/"));
    assert.deepEqual(uploads.map((name) => files.get(name)), [made.a.file]);
    assert.ok(uploads[0]!.startsWith(`files/participants/${made.a.participant}/`));
    assert.match(files.get("README.txt")!.toString("utf8"), /participants\.csv\s+1 /);
    const withoutFiles = unzip(await collect(buildExport(sql, made.a.org, { includeFiles: false })));
    assert.equal([...withoutFiles.keys()].some((name) => name.startsWith("files/")), false);

    // Requests: one an hour per business, downloads only while the asker is still an owner, cancelled links stop.
    const first = await store.request({ organisationId: made.a.org, userId: made.a.owner, includeFiles: true });
    assert.ok("created" in first);
    assert.ok("retryAt" in await store.request({ organisationId: made.a.org, userId: made.a.owner, includeFiles: true }));
    assert.ok("created" in await store.request({ organisationId: made.b.org, userId: made.b.owner, includeFiles: false }), "another business is not held up");
    assert.equal(await store.get(made.b.org, first.created.id), undefined, "another business cannot see it");
    assert.equal(await store.revoke(made.b.org, first.created.id), false, "or cancel it");
    assert.equal((await store.startDownload(first.created.id))?.organisationId, made.a.org);
    await sql`update memberships set role = 'administrator' where organisation_id = ${made.a.org} and user_id = ${made.a.owner}`;
    assert.equal(await store.startDownload(first.created.id), undefined, "no longer an owner");
    await sql`update memberships set role = 'owner' where organisation_id = ${made.a.org} and user_id = ${made.a.owner}`;
    for (let index = 1; index < MAX_DOWNLOADS; index += 1) assert.ok(await store.startDownload(first.created.id));
    assert.equal(await store.startDownload(first.created.id), undefined, "download limit");
    await sql`update data_exports set downloads = 0 where id = ${first.created.id}`;
    assert.equal(await store.revoke(made.a.org, first.created.id), true);
    assert.equal(await store.startDownload(first.created.id), undefined, "cancelled");
  } finally {
    for (const side of Object.values(made)) {
      await sql`delete from organisations where id = ${side.org}`;
      await sql`delete from users where id = ${side.owner}`;
    }
    await store.close();
    await sql.end();
  }
});
