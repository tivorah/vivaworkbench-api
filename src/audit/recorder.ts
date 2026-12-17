/**
 * The audit log's one way in. Every entry, whether a route records it on purpose or the catch-all below writes it,
 * passes through `record`, which:
 *  - fills in who (and their name at the time), the IP address, the browser or app and the request id from the request,
 *  - adds a plain-language summary,
 *  - strips secrets and long free text (audit/redact.ts),
 *  - and never lets a failure to write the log break the request: the error is logged and the request carries on.
 *
 * The catch-all: a successful POST, PUT, PATCH or DELETE under /v1 that recorded nothing itself gets an entry worked
 * out from its route (audit/describe.ts), and so does a download or export (a GET answered as an attachment).
 * Routes that record their own, richer entry are not logged twice.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuditEvent } from "../domain.js";
import type { Repository } from "../repositories/index.js";
import { describeDownload, describeRoute, summarise } from "./describe.js";
import { changesFromBody, scrubChanges, scrubMetadata } from "./redact.js";

interface Scope { request: FastifyRequest; recorded: number; }
const scopes = new AsyncLocalStorage<Scope>();
/** Requests in flight by id, for entries recorded outside the request's async context but naming its id. */
const byRequestId = new Map<string, Scope>();
const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** Writes that change nothing anyone would audit (error reports from the browser, the read-marks on notifications, the dashboard's own layout). */
const NOT_AUDITED = [/^\/v1\/client-errors$/, /^\/v1\/notifications\/read$/, /^\/v1\/dashboard\/layout$/, /^\/v1\/events/];

const wrapped = new WeakSet<object>();
type Writer = (event: AuditEvent) => Promise<void>;

const userAgentOf = (request: FastifyRequest) => {
  const value = request.headers["user-agent"];
  return typeof value === "string" && value ? value.slice(0, 300) : undefined;
};
const nameOf = (principal: FastifyRequest["principal"]) => principal ? `${principal.firstName} ${principal.lastName}`.trim() || principal.email : undefined;

/** The entry as it is stored: context filled in, summary added, secrets and long text removed. */
export function prepare(event: AuditEvent, request?: FastifyRequest): AuditEvent {
  const principal = request?.principal;
  const metadata = scrubMetadata(event.metadata);
  const actorUserId = event.actorUserId ?? principal?.id;
  return {
    ...event,
    organisationId: event.organisationId ?? principal?.organisation.id,
    actorUserId,
    actorName: event.actorName ?? (principal && actorUserId === principal.id ? nameOf(principal) : undefined),
    summary: (event.summary ?? summarise(event.action, metadata)).slice(0, 300),
    changes: scrubChanges(event.changes),
    requestId: event.requestId ?? request?.id,
    ipAddress: event.ipAddress ?? request?.ip,
    userAgent: event.userAgent ?? (request ? userAgentOf(request) : undefined),
    metadata,
  };
}

/**
 * Makes `repository.appendAudit` the recorder: context, summary and scrubbing added, failures logged and swallowed.
 * Safe to call more than once for the same repository.
 */
export function installAuditRecorder(app: FastifyInstance, repository: Repository) {
  if (!wrapped.has(repository)) {
    wrapped.add(repository);
    const write: Writer = repository.appendAudit.bind(repository);
    repository.appendAudit = async (event: AuditEvent) => {
      const scope = scopes.getStore() ?? (event.requestId ? byRequestId.get(event.requestId) : undefined);
      try {
        if (scope) scope.recorded += 1;
        await write(prepare(event, scope?.request));
      } catch (error) {
        // The audit log must never stop the work it describes.
        (scope?.request.log ?? app.log).error({ action: event.action, reason: (error as Error)?.message?.slice(0, 200) }, "audit entry could not be written");
      }
    };
  }

  app.addHook("onRequest", (request, _reply, done) => {
    const scope: Scope = { request, recorded: 0 };
    byRequestId.set(request.id, scope);
    scopes.run(scope, done);
  });
  app.addHook("onRequestAbort", async (request) => { byRequestId.delete(request.id); });
  app.addHook("onResponse", async (request, reply) => {
    const scope = byRequestId.get(request.id);
    try {
      if (!scope || scope.recorded > 0 || reply.statusCode >= 400) return;
      const url = request.routeOptions.url ?? "";
      if (!url.startsWith("/v1/") || NOT_AUDITED.some((pattern) => pattern.test(url))) return;
      const principal = request.principal;
      const params = (request.params ?? {}) as Record<string, unknown>;
      if (WRITES.has(request.method)) {
        // Public forms (job applications, enquiries) have no signed-in person: they record their own entries if any.
        if (!principal) return;
        const described = describeRoute(request.method, url, params, principal.id);
        if (!described) return;
        await repository.appendAudit({ ...described, organisationId: principal.organisation.id, actorUserId: principal.id, changes: changesFromBody(request.body), metadata: { method: request.method, route: url, status: reply.statusCode }, requestId: request.id });
        return;
      }
      const disposition = reply.getHeader("content-disposition");
      if (request.method === "GET" && principal && typeof disposition === "string" && /^attachment/i.test(disposition)) {
        const described = describeDownload(url, params, principal.id);
        if (!described) return;
        const file = /filename="?([^";]+)"?/i.exec(disposition)?.[1];
        await repository.appendAudit({ ...described, organisationId: principal.organisation.id, actorUserId: principal.id, metadata: { route: url, ...(file ? { file: file.slice(0, 160) } : {}) }, requestId: request.id });
      }
    } catch (error) {
      request.log.error({ reason: (error as Error)?.message?.slice(0, 200) }, "audit catch-all failed");
    } finally {
      byRequestId.delete(request.id);
    }
  });
}
