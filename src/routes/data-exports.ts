/**
 * Export all business data. Owners only.
 *   GET    /data-exports              recent requests, and whether another may be made now
 *   POST   /data-exports              { includeFiles } asks for one: the link is emailed to the owner (one per business an hour)
 *   POST   /data-exports/:id/link     a ten-minute link for the owner's own browser, to download straight away
 *   DELETE /data-exports/:id          cancels a request's link
 *   GET    /public/data-exports/download?token=…   the ZIP, built from the database as it downloads
 *
 * The download needs no session (it is opened from an email), so the signed link is the key: see exports/store.ts.
 * The token is sent in the query string because request logs drop query strings (app.ts), never the path.
 */
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { dataExportReadyEmail, dataExportRequestedEmail } from "../email/messages.js";
import { emailConfigured, sendEmail } from "../email/send.js";
import { buildExport } from "../exports/build.js";
import { APP_LINK_MINUTES, createDataExportStore, EMAIL_LINK_HOURS, MAX_DOWNLOADS, readExportLink, REQUEST_INTERVAL_MINUTES, signExportLink, type DataExportStore } from "../exports/store.js";
import { apiOrigin } from "../leads/present.js";
import { MemoryRepository } from "../repositories/index.js";

const stores = new WeakMap<object, DataExportStore | null>();
/** The export store, or undefined without a database (the in-memory test setup cannot export). */
export function dataExportsFor(app: FastifyInstance): DataExportStore | undefined {
  const key = app.repository as object;
  if (!stores.has(key)) {
    const store = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createDataExportStore(process.env.DATABASE_URL) : null;
    stores.set(key, store);
    if (store) app.addHook("onClose", async () => { await store.close(); });
  }
  return stores.get(key) ?? undefined;
}

export const downloadPath = (token: string) => `/v1/public/data-exports/download?token=${encodeURIComponent(token)}`;

const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Exporting needs the database to be set up." } });
const notFound = (reply: FastifyReply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "Export not found" } });

/** Only a business's owners (the built-in role, not a custom role based on it) can take all of its records away. */
async function ownerOnly(request: FastifyRequest, reply: FastifyReply) {
  const principal = request.principal;
  if (!principal || principal.role !== "owner" || principal.customRoleId) return reply.code(403).send({ error: { code: "OWNER_REQUIRED", message: "Only an owner of the business can export all of its data." } });
}

export const dataExportRoutes: FastifyPluginAsync = async (app) => {
  const store = dataExportsFor(app);
  const owner = { preHandler: [app.requireAuth, ownerOnly] };

  app.get("/data-exports", owner, async (request, reply) => {
    if (!store) return unavailable(reply);
    const items = await store.list(request.principal!.organisation.id);
    const last = items[0];
    const nextAt = last ? new Date(Date.parse(last.createdAt) + REQUEST_INTERVAL_MINUTES * 60_000) : undefined;
    return { data: { items, nextRequestAt: nextAt && nextAt.getTime() > Date.now() ? nextAt.toISOString() : undefined, emailReady: emailConfigured(), linkHours: EMAIL_LINK_HOURS, maxDownloads: MAX_DOWNLOADS } };
  });

  app.post("/data-exports", { ...owner, config: { rateLimit: { max: 5, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const parsed = z.object({ includeFiles: z.boolean().default(true) }).strict().safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose whether to include uploaded files." } });
    const principal = request.principal!;
    const outcome = await store.request({ organisationId: principal.organisation.id, userId: principal.id, includeFiles: parsed.data.includeFiles });
    if ("retryAt" in outcome) {
      const seconds = Math.max(1, Math.ceil((Date.parse(outcome.retryAt) - Date.now()) / 1000));
      return reply.code(429).header("retry-after", String(seconds)).send({ error: { code: "EXPORT_TOO_SOON", message: "This business already asked for an export in the last hour. Use the link from that one, or try again later.", retryAt: outcome.retryAt } });
    }
    const created = outcome.created;
    const link = `${apiOrigin()}${downloadPath(signExportLink(created.id, new Date(created.expiresAt)))}`;
    const sent = await sendEmail(dataExportReadyEmail({ to: principal.email, firstName: principal.firstName || "Hello", organisation: principal.organisation.name, url: link, hours: EMAIL_LINK_HOURS, downloads: MAX_DOWNLOADS, includeFiles: created.includeFiles }), request.log);
    await store.setEmailStatus(created.id, sent.status);
    if (sent.status === "not_set_up" && process.env.NODE_ENV !== "production") request.log.warn({ exportId: created.id }, "Email is not set up: use the Download button in Settings to fetch the export");
    // The other owners hear about it too, so an export nobody expected is noticed.
    const others = (await app.repository.listMembers(principal.organisation.id)).filter((member) => member.role === "owner" && !member.customRole && member.status === "active" && member.userId !== principal.id).map((member) => member.email);
    if (others.length) await sendEmail(dataExportRequestedEmail({ to: others, organisation: principal.organisation.name, by: `${principal.firstName} ${principal.lastName}`.trim() || principal.email }), request.log);
    const appLink = signExportLink(created.id, new Date(Math.min(Date.parse(created.expiresAt), Date.now() + APP_LINK_MINUTES * 60_000)));
    return reply.code(201).send({ data: { export: { ...created, emailStatus: sent.status }, emailed: sent.status === "sent", downloadPath: downloadPath(appLink) } });
  });

  app.post("/data-exports/:id/link", { ...owner, config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const found = await store.get(request.principal!.organisation.id, (request.params as { id: string }).id);
    if (!found) return notFound(reply);
    if (found.status !== "ready") return reply.code(410).send({ error: { code: "EXPORT_UNAVAILABLE", message: found.status === "revoked" ? "This export's link was cancelled. Ask for a new export." : found.status === "used_up" ? "This export has been downloaded the most times allowed. Ask for a new export." : "This export's link has run out. Ask for a new export." } });
    const appLink = signExportLink(found.id, new Date(Math.min(Date.parse(found.expiresAt), Date.now() + APP_LINK_MINUTES * 60_000)));
    return { data: { downloadPath: downloadPath(appLink) } };
  });

  app.delete("/data-exports/:id", { ...owner, config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const organisationId = request.principal!.organisation.id;
    const id = (request.params as { id: string }).id;
    if (!(await store.get(organisationId, id))) return notFound(reply);
    await store.revoke(organisationId, id);
    return { data: await store.get(organisationId, id) };
  });

  // Opened from an email or by the owner's browser: no session, no cookie. The link decides everything.
  app.get("/public/data-exports/download", { config: { rateLimit: { max: 10, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const id = readExportLink((request.query as { token?: unknown }).token);
    const gone = () => reply.code(410).type("text/plain; charset=utf-8").send("This download link has run out or was cancelled. Ask for a new export in VivaWorkbench: Settings › Security & data.");
    if (!id) return gone();
    const found = await store.startDownload(id);
    if (!found) return gone();
    const organisation = await store.organisation(found.organisationId);
    if (!organisation) return gone();
    const day = new Date().toISOString().slice(0, 10);
    const name = `vivaworkbench-export-${organisation.slug.replace(/[^a-z0-9-]/gi, "") || "business"}-${day}.zip`;
    request.log.info({ exportId: found.id, organisationId: found.organisationId, download: found.downloads }, "data export download started");
    const log = request.log;
    async function* bytes() {
      try { yield* buildExport(store!.sql, found!.organisationId, { includeFiles: found!.includeFiles }); }
      catch (error) { log.error({ exportId: found!.id, reason: (error as Error).message?.slice(0, 160) }, "data export failed while downloading"); throw error; }
    }
    return reply
      .header("content-type", "application/zip")
      .header("content-disposition", `attachment; filename="${name}"`)
      .header("referrer-policy", "no-referrer")
      .send(Readable.from(bytes()));
  });
};
