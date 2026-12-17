/**
 * The audit log: who did what, and when, across the business. For owners, administrators, compliance managers and
 * auditors (the `audit.read` permission). Read-only: entries can't be changed or removed, here or in the database.
 * Every query is limited to the signed-in person's own business.
 */
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requirePermission } from "../auth/permissions.js";
import type { AuditEntry, AuditQuery } from "../domain.js";
import { csvCell } from "../documents/rules.js";
import { attachmentDisposition } from "../participants/documents.js";
import { requestTimeZone } from "../http/time-zone.js";
import { AUDIT_EXPORT_MAX, AUDIT_PAGE_MAX, decodeAuditCursor } from "../repositories/repository.js";

const time = z.string().trim().max(40).refine((value) => !Number.isNaN(Date.parse(value)), "Use a date or an ISO time");
const filters = z.object({
  from: time.optional(), to: time.optional(),
  actor: z.string().uuid().optional(),
  entityType: z.string().trim().max(80).regex(/^[a-z0-9_]+$/).optional(),
  entityId: z.string().trim().max(120).optional(),
  action: z.string().trim().max(120).regex(/^[a-z0-9_.-]+$/i).optional(),
  q: z.string().trim().max(120).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(AUDIT_PAGE_MAX).default(50),
  tz: z.string().max(64).optional(),
});
type Filters = z.infer<typeof filters>;

/** A date on its own ("2026-12-01") means that whole day: `to` then runs to the end of it. */
const bound = (value: string | undefined, end: boolean) => {
  if (!value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) { const day = new Date(`${value}T00:00:00Z`); if (end) day.setUTCDate(day.getUTCDate() + 1); return day.toISOString(); }
  return new Date(value).toISOString();
};
const toQuery = (input: Filters, limit = input.limit): AuditQuery => ({
  from: bound(input.from, false), to: bound(input.to, true), actorUserId: input.actor, entityType: input.entityType, entityId: input.entityId,
  action: input.action, text: input.q || undefined, cursor: input.cursor, limit,
});
const invalid = (fields: unknown) => ({ error: { code: "VALIDATION_FAILED", message: "Check the audit filters", fields } });

/** The changed fields of an entry in one cell: "status: open → closed; notes". */
export function changesText(entry: AuditEntry) {
  const changes = entry.changes;
  if (!changes) return "";
  const value = (input: unknown) => (input === null || input === undefined ? "–" : Array.isArray(input) ? input.join(", ") : String(input));
  return (changes.fields ?? Object.keys({ ...changes.before, ...changes.after })).map((field) => {
    const before = changes.before && field in changes.before ? value(changes.before[field]) : undefined;
    const after = changes.after && field in changes.after ? value(changes.after[field]) : undefined;
    return before !== undefined && after !== undefined ? `${field}: ${before} → ${after}` : after !== undefined ? `${field}: ${after}` : field;
  }).join("; ");
}

export const auditRoutes: FastifyPluginAsync = async (app) => {
  const read = requirePermission("audit", "read");
  app.addHook("preHandler", app.requireAuth);

  app.get("/audit", { preHandler: read }, async (request, reply) => {
    const parsed = filters.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error.flatten().fieldErrors));
    if (parsed.data.cursor && !decodeAuditCursor(parsed.data.cursor)) return reply.code(400).send(invalid({ cursor: ["This page link is no longer valid"] }));
    const page = await app.repository.listAuditEvents(request.principal!.organisation.id, toQuery(parsed.data));
    return { data: page.items, nextCursor: page.nextCursor ?? null };
  });

  app.get("/audit/options", { preHandler: read }, async (request) => ({ data: await app.repository.auditOptions(request.principal!.organisation.id) }));

  /** The filtered log as a spreadsheet (newest first, at most AUDIT_EXPORT_MAX entries). The export is itself logged. */
  app.get("/audit/export.csv", { preHandler: read, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = filters.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error.flatten().fieldErrors));
    const principal = request.principal!;
    const entries: AuditEntry[] = [];
    let cursor: string | undefined;
    do {
      const page = await app.repository.listAuditEvents(principal.organisation.id, { ...toQuery(parsed.data, AUDIT_PAGE_MAX), cursor });
      entries.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor && entries.length < AUDIT_EXPORT_MAX);
    const rows = entries.slice(0, AUDIT_EXPORT_MAX);
    const timeZone = requestTimeZone(request.query);
    const stamp = new Intl.DateTimeFormat("en-AU", { timeZone, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    const lines = [
      ["When", "Time (UTC)", "Who", "Action", "What happened", "Record type", "Record id", "Changed fields", "IP address", "Device", "Entry id"],
      ...rows.map((entry) => [stamp.format(new Date(entry.at)), entry.at, entry.actor?.name ?? "System", entry.action, entry.summary, entry.entityType, entry.entityId ?? "", changesText(entry), entry.ipAddress ?? "", entry.userAgent ?? "", entry.id]),
    ];
    const filtersUsed = Object.fromEntries(Object.entries({ from: parsed.data.from, to: parsed.data.to, actor: parsed.data.actor, entityType: parsed.data.entityType, entityId: parsed.data.entityId, action: parsed.data.action, q: parsed.data.q }).filter(([, value]) => value));
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "audit.exported", entityType: "audit_log", requestId: request.id, ipAddress: request.ip, metadata: { rows: rows.length, truncated: Boolean(cursor), filters: filtersUsed } });
    const today = new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date());
    return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", attachmentDisposition(`audit-log-${today}.csv`))
      .send(`﻿${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}\r\n`);
  });
};
