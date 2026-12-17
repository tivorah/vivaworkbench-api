/**
 * Export requests (migration 0049) and the signed links that download them.
 *
 * A link is `<export id>.<expiry, unix seconds>.<HMAC>` under a key derived from AUTH_SECRET, so it cannot be made up
 * or stretched. It names the request row only: which business is exported comes from that row, and the row must still
 * be live (not cancelled, not past its own expiry, under its download limit) and the owner who asked must still be an
 * active owner of that business when the download starts.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type postgres from "postgres";
import { createDatabaseClient } from "../db/connection.js";

/** How long the emailed link works. */
export const EMAIL_LINK_HOURS = 24;
/** How long a link handed to the signed-in owner's browser works: just long enough to start the download. */
export const APP_LINK_MINUTES = 10;
/** One export request per business per hour. */
export const REQUEST_INTERVAL_MINUTES = 60;
/** Downloads allowed per request (a dropped connection can be retried). */
export const MAX_DOWNLOADS = 5;

export interface DataExport {
  id: string; organisationId: string; requestedBy: string; requestedByName: string; includeFiles: boolean;
  status: "ready" | "revoked" | "expired" | "used_up"; expiresAt: string; downloads: number; lastDownloadedAt?: string; emailStatus?: string; createdAt: string;
}

const secret = () => process.env.AUTH_SECRET || "local-development-secret-change-before-production";
const linkKey = () => createHash("sha256").update(`data-export-link:${secret()}`).digest();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function signExportLink(id: string, expiresAt: Date) {
  const expiry = Math.floor(expiresAt.getTime() / 1000);
  const signature = createHmac("sha256", linkKey()).update(`${id}.${expiry}`).digest("base64url");
  return `${id}.${expiry}.${signature}`;
}

/** The export id a link names, if the link is genuine and has not run out. */
export function readExportLink(token: unknown, now = new Date()): string | undefined {
  if (typeof token !== "string" || token.length > 200) return undefined;
  const [id, expiry, signature] = token.split(".");
  if (!id || !expiry || !signature || !uuid.test(id) || !/^\d{1,12}$/.test(expiry)) return undefined;
  const expected = Buffer.from(createHmac("sha256", linkKey()).update(`${id}.${expiry}`).digest("base64url"));
  const supplied = Buffer.from(signature);
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return undefined;
  if (Number(expiry) * 1000 <= now.getTime()) return undefined;
  return id.toLowerCase();
}

const iso = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
function toExport(row: Record<string, unknown>): DataExport {
  const expiresAt = iso(row.expires_at)!;
  const downloads = Number(row.downloads);
  const status = row.status === "revoked" ? "revoked" : Date.parse(expiresAt) <= Date.now() ? "expired" : downloads >= MAX_DOWNLOADS ? "used_up" : "ready";
  return {
    id: String(row.id), organisationId: String(row.organisation_id), requestedBy: String(row.requested_by), requestedByName: String(row.requested_by_name ?? "").trim() || "An owner",
    includeFiles: Boolean(row.include_files), status, expiresAt, downloads, lastDownloadedAt: iso(row.last_downloaded_at), emailStatus: row.email_status ? String(row.email_status) : undefined, createdAt: iso(row.created_at)!,
  };
}

export function createDataExportStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl) as postgres.Sql<Record<string, unknown>>;
  const withName = (where: postgres.PendingQuery<postgres.Row[]>) => sql`
    select e.*, trim(concat(u.first_name, ' ', u.last_name)) as requested_by_name
    from data_exports e left join users u on u.id = e.requested_by
    where ${where}`;
  return {
    sql,
    close: () => sql.end({ timeout: 2 }),

    /**
     * A new request, unless this business asked within the last hour (then when it may ask again). Two owners asking at
     * the same moment are put one after the other by a lock on the business, so only one gets through.
     */
    async request(input: { organisationId: string; userId: string; includeFiles: boolean }): Promise<{ created: DataExport } | { retryAt: string }> {
      return await sql.begin(async (transaction) => {
        await transaction`select pg_advisory_xact_lock(hashtext(${`data-export:${input.organisationId}`}))`;
        const [recent] = await transaction`select created_at from data_exports where organisation_id = ${input.organisationId} and created_at > now() - make_interval(mins => ${REQUEST_INTERVAL_MINUTES}) order by created_at desc limit 1`;
        if (recent) return { retryAt: new Date(new Date(recent.created_at as string).getTime() + REQUEST_INTERVAL_MINUTES * 60_000).toISOString() };
        const [created] = await transaction`insert into data_exports (organisation_id, requested_by, include_files, expires_at)
          values (${input.organisationId}, ${input.userId}, ${input.includeFiles}, now() + make_interval(hours => ${EMAIL_LINK_HOURS})) returning id`;
        const [row] = await transaction`select e.*, trim(concat(u.first_name, ' ', u.last_name)) as requested_by_name from data_exports e left join users u on u.id = e.requested_by where e.id = ${created!.id as string}`;
        return { created: toExport(row!) };
      }) as { created: DataExport } | { retryAt: string };
    },

    async list(organisationId: string, limit = 10) {
      const rows = await withName(sql`e.organisation_id = ${organisationId} order by e.created_at desc limit ${limit}`);
      return rows.map(toExport);
    },

    /** One request, only within its own business. */
    async get(organisationId: string, id: string) {
      if (!uuid.test(id)) return undefined;
      const [row] = await withName(sql`e.organisation_id = ${organisationId} and e.id = ${id}`);
      return row ? toExport(row) : undefined;
    },

    async setEmailStatus(id: string, status: string) { await sql`update data_exports set email_status = ${status} where id = ${id}`; },

    async revoke(organisationId: string, id: string) {
      if (!uuid.test(id)) return false;
      const rows = await sql`update data_exports set status = 'revoked' where organisation_id = ${organisationId} and id = ${id} and status = 'ready' returning id`;
      return rows.length > 0;
    },

    /**
     * Counts one download and returns the request, if it may still be downloaded: live, within its time and download
     * limit, and asked for by someone who is still an active owner of that business. The count goes up before any
     * bytes are sent, so the limit holds even when downloads start at the same moment.
     */
    async startDownload(id: string): Promise<DataExport | undefined> {
      const [row] = await sql`
        update data_exports e set downloads = e.downloads + 1, last_downloaded_at = now()
        where e.id = ${id} and e.status = 'ready' and e.expires_at > now() and e.downloads < ${MAX_DOWNLOADS}
          and exists (
            select 1 from memberships m join users u on u.id = m.user_id
            where m.organisation_id = e.organisation_id and m.user_id = e.requested_by and m.role = 'owner'
              and m.custom_role_id is null and coalesce(m.status, 'active') = 'active' and u.is_active)
        returning e.*`;
      return row ? toExport(row) : undefined;
    },

    async organisation(id: string) {
      const [row] = await sql`select name, slug from organisations where id = ${id}`;
      return row ? { name: String(row.name), slug: String(row.slug) } : undefined;
    },
  };
}

export type DataExportStore = ReturnType<typeof createDataExportStore>;
