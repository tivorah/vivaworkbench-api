import assert from "node:assert/strict";
import { test } from "node:test";
import type { LightMyRequestResponse } from "fastify";
import { buildApp } from "../app.js";
import { MemoryRepository } from "../repositories/index.js";
import { can } from "../auth/permissions.js";
import { describeDownload, describeRoute, summarise } from "./describe.js";
import { changesFromBody, diff, scrubChanges, scrubMetadata } from "./redact.js";

const secret = "test-secret-that-is-long-enough-1234";
const cookieFrom = (response: LightMyRequestResponse) => response.headers["set-cookie"]?.toString().split(";")[0] ?? "";
const workspace = (email: string, organisationName: string) => ({ organisationName, firstName: "Olivia", lastName: "Owner", email, password: "SecurePass123!" });

async function setUp(extra?: (app: ReturnType<typeof buildApp>) => void) {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  extra?.(app);
  const registration = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("owner@audit.test", "Audit Care") });
  assert.equal(registration.statusCode, 201);
  return { repository, app, cookie: cookieFrom(registration), organisationId: registration.json().data.organisation.id as string };
}
async function addMember(app: ReturnType<typeof buildApp>, repository: MemoryRepository, organisationId: string, email: string, role: MemoryRepository["memberships"][number]["role"]) {
  const account = await app.providerAuth.api.signUpEmail({ body: { name: "Team Member", email, password: "MemberSecure123!" } });
  repository.users.push({ id: account.user.id, email, firstName: "Team", lastName: "Member", passwordHash: "managed-by-better-auth", isActive: true });
  repository.memberships.push({ organisationId, userId: account.user.id, role });
  const login = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { email, password: "MemberSecure123!" } });
  assert.equal(login.statusCode, 200);
  return cookieFrom(login);
}

test("routes without an entry of their own are described from their path", () => {
  assert.deepEqual(describeRoute("POST", "/v1/participants/:participantId/notes", { participantId: "p1" }), { action: "participant.note_created", entityType: "participant", entityId: "p1" });
  assert.deepEqual(describeRoute("DELETE", "/v1/participants/:participantId/notes/:noteId", { participantId: "p1", noteId: "n1" }), { action: "participant.note_deleted", entityType: "participant", entityId: "p1" });
  assert.deepEqual(describeRoute("PATCH", "/v1/homes/:homeId", { homeId: "h1" }), { action: "home.updated", entityType: "home", entityId: "h1" });
  assert.deepEqual(describeRoute("POST", "/v1/participants/:id/close", { id: "p1" }), { action: "participant.close", entityType: "participant", entityId: "p1" });
  assert.deepEqual(describeRoute("POST", "/v1/shifts/:shiftId/:action", { shiftId: "s1", action: "clock-in" }), { action: "shift.clock_in", entityType: "shift", entityId: "s1" });
  assert.deepEqual(describeRoute("POST", "/v1/finance/pay-runs/:payRunId/approve", { payRunId: "r1" }), { action: "finance_pay_run.approve", entityType: "finance_pay_run", entityId: "r1" });
  assert.deepEqual(describeRoute("PATCH", "/v1/leads/sources/:id", { id: "x" }), { action: "lead_source.updated", entityType: "lead_source", entityId: "x" });
  assert.deepEqual(describeRoute("POST", "/v1/me/close-account", {}, "u1"), { action: "user.close_account", entityType: "user", entityId: "u1" });
  assert.deepEqual(describeRoute("POST", "/v1/access/invitations", {}), { action: "invitation.created", entityType: "invitation", entityId: undefined });
  assert.deepEqual(describeRoute("PUT", "/v1/employees/:id/availability", { id: "e1" }), { action: "employee.availability_updated", entityType: "employee", entityId: "e1" });
  assert.deepEqual(describeRoute("POST", "/v1/trash/:trashId/restore", { trashId: "t1" }), { action: "trash.restore", entityType: "trash", entityId: "t1" });
  assert.equal(describeDownload("/v1/finance/timesheets/export", {})?.action, "finance_timesheet.exported");
  assert.equal(describeDownload("/v1/documents/:documentId/acknowledgements.csv", { documentId: "d1" })?.action, "document.acknowledgement_exported");
  assert.equal(describeDownload("/v1/participants/:participantId/documents/:documentId/download", { participantId: "p1", documentId: "d1" })?.action, "participant.document_downloaded");
  assert.equal(summarise("member.role_changed", { from: "Support worker", to: "Auditor" }), "Changed a team member's role from Support worker to Auditor");
  assert.equal(summarise("integration.xero.connected"), "Xero connected");
  assert.equal(summarise("home.room_created"), "Home room created");
});

test("secrets, hashes, tokens and free text never reach the audit log", () => {
  const metadata = scrubMetadata({ password: "hunter2hunter2", newPassword: "x", token: "abc", accessToken: "t", passwordHash: "$argon2", code: "123456", emailCode: true, nested: { refreshToken: "r", ok: "fine" }, email: "a@b.test", long: "x".repeat(1000) });
  assert.equal(metadata.password, "[redacted]");
  assert.equal(metadata.newPassword, "[redacted]");
  assert.equal(metadata.token, "[redacted]");
  assert.equal(metadata.accessToken, "[redacted]");
  assert.equal(metadata.passwordHash, "[redacted]");
  assert.equal(metadata.code, "[redacted]");
  assert.equal(metadata.emailCode, true, "a yes/no setting is not a secret");
  assert.deepEqual(metadata.nested, { refreshToken: "[redacted]", ok: "fine" });
  assert.ok(String(metadata.long).length <= 400);

  const changes = changesFromBody({ status: "active", body: "Case note about a seizure", password: "nope", role: "auditor", firstName: "Ethan", startsAt: "2026-12-01T09:00:00.000Z" });
  assert.deepEqual(changes?.fields, ["status", "body", "password", "role", "firstName", "startsAt"]);
  assert.deepEqual(changes?.after, { status: "active", role: "auditor", startsAt: "2026-12-01T09:00:00.000Z" }, "values only for plain facts, never free text, names or secrets");

  assert.deepEqual(diff({ status: "intake", firstName: "Ethan", ndisNumber: "430112233" }, { status: "active", firstName: "Ethan", ndisNumber: "430112233" }, ["status", "firstName", "ndisNumber"]),
    { fields: ["status"], before: { status: "intake" }, after: { status: "active" } });
  assert.equal(scrubChanges({ before: { token: "x" } }), undefined);
});

test("writes are logged once: rich entries where a route records one, the catch-all elsewhere", async () => {
  // A route that records nothing itself (registered the way any /v1 route is).
  const { repository, app, cookie, organisationId } = await setUp((app) => app.register(async (api) => { api.post("/v1/widgets/:widgetId/archive", { preHandler: app.requireAuth }, async () => ({ data: { ok: true } })); }));
  const before = repository.audits.length;
  const created = await app.inject({ method: "POST", url: "/v1/participants", headers: { cookie, "user-agent": "AuditTest/1.0" }, payload: { firstName: "Grace", lastName: "Martin", status: "intake" } });
  assert.equal(created.statusCode, 201);
  const participantId = created.json().data.id as string;
  const added = repository.audits.slice(before);
  assert.deepEqual(added.map((event) => event.action), ["participant.created"], "no second, generic entry for a route that records its own");
  assert.equal(added[0]!.actorName, "Olivia Owner");
  assert.equal(added[0]!.userAgent, "AuditTest/1.0");
  assert.equal(added[0]!.summary, "Added a participant");

  const updated = await app.inject({ method: "PATCH", url: `/v1/participants/${participantId}`, headers: { cookie }, payload: { status: "active", preferredName: "Gracie" } });
  assert.equal(updated.statusCode, 200);
  const update = repository.audits.at(-1)!;
  assert.equal(update.action, "participant.updated");
  assert.deepEqual([...(update.changes?.fields ?? [])].sort(), ["preferredName", "status"]);
  assert.deepEqual({ before: update.changes?.before, after: update.changes?.after }, { before: { status: "intake" }, after: { status: "active" } }, "values for plain facts only; the preferred name is listed, not copied");

  const archived = await app.inject({ method: "POST", url: "/v1/widgets/w-1/archive", headers: { cookie }, payload: { reason: "duplicate", secretKey: "shh" } });
  assert.equal(archived.statusCode, 200);
  const generic = repository.audits.at(-1)!;
  assert.equal(generic.action, "widget.archive");
  assert.equal(generic.entityId, "w-1");
  assert.equal(generic.organisationId, organisationId);
  assert.equal(generic.summary, "Widget archive");
  assert.deepEqual(generic.changes, { fields: ["reason", "secretKey"], after: { reason: "duplicate" } });

  // Refused writes are not logged by the catch-all.
  const count = repository.audits.length;
  const refused = await app.inject({ method: "PATCH", url: `/v1/participants/${participantId}`, headers: { cookie }, payload: { status: "nonsense" } });
  assert.equal(refused.statusCode, 400);
  assert.equal(repository.audits.length, count);
  await app.close();
});

test("a failure to write the audit log never breaks the request", async () => {
  const repository = new MemoryRepository();
  repository.appendAudit = async () => { throw new Error("audit store unavailable"); };
  const app = buildApp({ repository, authSecret: secret, logger: false });
  const registration = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("owner@broken-audit.test", "Broken Audit Care") });
  assert.equal(registration.statusCode, 201);
  const created = await app.inject({ method: "POST", url: "/v1/participants", headers: { cookie: cookieFrom(registration) }, payload: { firstName: "Ivy", lastName: "Stone", status: "active" } });
  assert.equal(created.statusCode, 201);
  await app.close();
});

test("failed sign-ins are recorded with a masked email and never the password", async () => {
  const { repository, app, organisationId } = await setUp();
  const wrong = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "owner@audit.test", password: "NotThePassword1!" } });
  assert.equal(wrong.statusCode, 401);
  const failed = repository.audits.filter((event) => event.action === "session.failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.organisationId, organisationId);
  assert.equal(failed[0]!.metadata?.reason, "wrong_password");
  assert.notEqual(failed[0]!.metadata?.email, "owner@audit.test");
  assert.doesNotMatch(JSON.stringify(repository.audits), /NotThePassword1!/);

  const unknown = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "nobody@audit.test", password: "Whatever123!" } });
  assert.equal(unknown.statusCode, 401);
  const stray = repository.audits.filter((event) => event.action === "session.failed").at(-1)!;
  assert.equal(stray.organisationId, undefined, "an unknown email belongs to no business");
  assert.equal(stray.metadata?.reason, "unknown_account");
  await app.close();
});

test("the audit log is for owners, administrators, compliance managers and auditors, and only their own business", async () => {
  assert.equal(can("owner", "audit", "read"), true);
  assert.equal(can("administrator", "audit", "read"), true);
  assert.equal(can("auditor", "audit", "read"), true);
  assert.equal(can("compliance_manager", "audit", "read"), true);
  assert.equal(can("support_worker", "audit", "read"), false);
  assert.equal(can("finance_officer", "audit", "read"), false);

  const { repository, app, cookie, organisationId } = await setUp();
  const other = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("owner@elsewhere.test", "Elsewhere Care") });
  await app.inject({ method: "POST", url: "/v1/participants", headers: { cookie: cookieFrom(other) }, payload: { firstName: "Other", lastName: "Business", status: "active" } });
  await app.inject({ method: "POST", url: "/v1/participants", headers: { cookie }, payload: { firstName: "Mine", lastName: "Only", status: "active" } });

  const auditorCookie = await addMember(app, repository, organisationId, "auditor@audit.test", "auditor");
  const workerCookie = await addMember(app, repository, organisationId, "worker@audit.test", "support_worker");
  assert.equal((await app.inject({ method: "GET", url: "/v1/audit", headers: { cookie: workerCookie } })).statusCode, 403);
  assert.equal((await app.inject({ method: "GET", url: "/v1/audit" })).statusCode, 401);

  const asAuditor = await app.inject({ method: "GET", url: "/v1/audit", headers: { cookie: auditorCookie } });
  assert.equal(asAuditor.statusCode, 200);
  const entries = asAuditor.json().data as Array<{ action: string; summary: string; actor?: { name: string }; at: string }>;
  assert.ok(entries.length > 0);
  assert.ok(entries.every((entry, index) => index === 0 || entries[index - 1]!.at >= entry.at), "newest first");
  assert.ok(entries.some((entry) => entry.action === "participant.created"));
  const otherOrganisation = repository.organisations.find((organisation) => organisation.name === "Elsewhere Care")!.id;
  const visibleIds = new Set(entries.map((entry) => (entry as unknown as { id: string }).id));
  assert.ok(repository.audits.filter((event) => event.organisationId === otherOrganisation).every((event) => !visibleIds.has(event.id!)), "another business's entries are never shown");

  // Filters and paging.
  const created = await app.inject({ method: "GET", url: "/v1/audit?action=participant.created", headers: { cookie } });
  assert.deepEqual(created.json().data.map((entry: { action: string }) => entry.action), ["participant.created"]);
  const sessions = await app.inject({ method: "GET", url: "/v1/audit?action=session.", headers: { cookie } });
  assert.ok(sessions.json().data.length >= 2 && sessions.json().data.every((entry: { action: string }) => entry.action.startsWith("session.")));
  const searched = await app.inject({ method: "GET", url: "/v1/audit?q=added%20a%20participant", headers: { cookie } });
  assert.equal(searched.json().data.length, 1);
  const first = await app.inject({ method: "GET", url: "/v1/audit?limit=2", headers: { cookie } });
  assert.equal(first.json().data.length, 2);
  assert.ok(first.json().nextCursor);
  const second = await app.inject({ method: "GET", url: `/v1/audit?limit=2&cursor=${encodeURIComponent(first.json().nextCursor)}`, headers: { cookie } });
  const pageIds = [...first.json().data, ...second.json().data].map((entry: { id: string }) => entry.id);
  assert.equal(new Set(pageIds).size, pageIds.length, "pages never repeat an entry");
  const future = await app.inject({ method: "GET", url: "/v1/audit?from=2999-01-01", headers: { cookie } });
  assert.deepEqual(future.json().data, []);
  assert.equal((await app.inject({ method: "GET", url: "/v1/audit?cursor=nonsense", headers: { cookie } })).statusCode, 400);

  const options = await app.inject({ method: "GET", url: "/v1/audit/options", headers: { cookie: auditorCookie } });
  assert.equal(options.statusCode, 200);
  assert.ok(options.json().data.entityTypes.includes("participant"));
  assert.ok(options.json().data.actors.some((actor: { name: string }) => actor.name === "Olivia Owner"));
  await app.close();
});

test("the audit log exports as CSV, and the export is itself logged", async () => {
  const { repository, app, cookie } = await setUp();
  await app.inject({ method: "POST", url: "/v1/participants", headers: { cookie }, payload: { firstName: "=cmd", lastName: "Martin", status: "active" } });
  const exported = await app.inject({ method: "GET", url: "/v1/audit/export.csv?entityType=participant", headers: { cookie } });
  assert.equal(exported.statusCode, 200);
  assert.match(String(exported.headers["content-type"]), /text\/csv/);
  assert.match(String(exported.headers["content-disposition"]), /attachment; filename="audit-log-/);
  const lines = exported.body.replace(/^﻿/, "").trim().split("\r\n");
  assert.match(lines[0]!, /^When,Time \(UTC\),Who,Action,What happened/);
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /participant\.created/);
  const logged = repository.audits.at(-1)!;
  assert.equal(logged.action, "audit.exported");
  assert.equal(logged.metadata?.rows, 1);
  assert.equal(repository.audits.filter((event) => event.action.endsWith("exported")).length, 1, "the catch-all does not log the download a second time");
  await app.close();
});
