/**
 * Words for the audit log: a plain-language summary for each action, and, for writes that record nothing themselves,
 * an action and record worked out from the route (POST /v1/participants/:participantId/notes → participant.note_created).
 */

const sentence = (value: string) => value.replace(/[._-]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\w/, (letter) => letter.toUpperCase());
const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value) : "");

type Describe = (metadata: Record<string, unknown>) => string;
/** Summaries for the actions recorded on purpose. Anything else is described from its name. */
const known: Record<string, string | Describe> = {
  "session.created": (m) => (m.twoStep ? "Signed in with an emailed code" : "Signed in"),
  "mobile.session.created": (m) => (m.twoStep ? "Signed in on the phone app with an emailed code" : "Signed in on the phone app"),
  "session.failed": (m) => `Sign-in failed${text(m.email) ? ` for ${text(m.email)}` : ""}${m.reason === "unknown_account" ? " (no such sign-in)" : m.reason === "wrong_password" ? " (wrong password)" : ""}`,
  "session.code_sent": "Sign-in code emailed",
  "session.code_failed": "Wrong sign-in code entered",
  "session.code_locked": "Sign-in stopped after too many wrong codes",
  "session.revoked": "Signed out",
  "session.workspace_selected": "Switched to this business",
  "password.reset_requested": "Asked for a password reset link",
  "password.reset": "Reset their password",
  "security.two_step_enabled": "Turned on two-step sign-in",
  "security.two_step_disabled": "Turned off two-step sign-in",
  "security.two_step_required": "Required two-step sign-in for everyone in the business",
  "security.two_step_optional": "Made two-step sign-in optional for the business",
  "workspace.created": "Created the business",
  "invitation.created": (m) => `Invited ${text(m.email) || "someone"}${text(m.role) ? ` as ${text(m.role)}` : ""}`,
  "invitation.revoked": "Cancelled an invitation",
  "invitation.accepted": (m) => `Accepted an invitation${text(m.role) ? ` as ${text(m.role)}` : ""}`,
  "member.role_changed": (m) => `Changed a team member's role${text(m.from) ? ` from ${text(m.from)}` : ""}${text(m.to) ? ` to ${text(m.to)}` : ""}`,
  "member.suspended": "Switched off a team member's access",
  "member.reactivated": "Switched a team member's access back on",
  "member.left": (m) => `${text(m.name) || "A team member"} left the business`,
  "member.closed_sign_in": (m) => `${text(m.name) || "A team member"} deleted their account`,
  "role.created": (m) => `Created the role ${text(m.name) || ""}`.trim(),
  "role.updated": (m) => `Changed the permissions of the role ${text(m.name) || ""}`.trim(),
  "role.deleted": "Deleted a role",
  "business_link.code_created": (m) => `Made a link code${text(m.email) ? ` for ${text(m.email)}` : ""}`,
  "business_link.code_cancelled": "Cancelled a link code",
  "business_link.joined": "Joined with a link code",
  "worker_link.code_created": "Made a worker link code",
  "worker_link.accepted": (m) => `Added ${text(m.name) || "a worker"} with their link code`,
  "sign_in.merge_started": "Started merging two sign-ins",
  "sign_in.merged": "Merged two sign-ins",
  "sign_in.merge_refused": "A sign-in merge was refused",
  "billing.plan_chosen": (m) => `Chose the ${text(m.plan) || ""} plan`.replace("  ", " "),
  "billing.plan_changed": (m) => `Changed the plan${text(m.plan) ? ` to ${text(m.plan)}` : ""}`,
  "billing.checkout_started": "Opened plan checkout",
  "trash.restored": "Put something back from Trash",
  "trash.deleted_permanently": "Deleted something for good from Trash",
  "trash.emptied": (m) => `Emptied Trash${typeof m.removed === "number" ? ` (${m.removed} items)` : ""}`,
  "participant.created": "Added a participant",
  "participant.updated": "Updated a participant's details",
  "participant.viewed": "Opened a participant's record",
  "participant.closed": "Closed a participant's record",
  "participant.deleted": "Deleted a participant",
  "employee.created": "Added a team member",
  "employee.left": "Marked a team member as left",
  "employee.returned": "Marked a team member as returned",
  "employee.deleted": "Deleted a team member",
  "incident.reported": (m) => `Reported incident ${text(m.number)}`.trim(),
  "incident.reviewed": (m) => `Reviewed incident ${text(m.number)}`.trim(),
  "incident.closed": (m) => `Closed incident ${text(m.number)}`.trim(),
  "incident.updated": (m) => `Added an update to incident ${text(m.number)}`.trim(),
  "shift_note.submitted": "Submitted a shift note",
  "shift_note.revised": "Revised a shift note",
  "finance.viewed": "Opened accounting and payroll",
  "audit.exported": (m) => `Exported the audit log${typeof m.rows === "number" ? ` (${m.rows} entries)` : ""}`,
};

/** A one-line description of an entry, for the log and its CSV. */
export function summarise(action: string, metadata: Record<string, unknown> = {}): string {
  const entry = known[action];
  if (typeof entry === "function") return entry(metadata);
  if (entry) return entry;
  const integration = /^integration\.([a-z0-9_-]+)\.(connected|disconnected|imported|requested|.+)$/.exec(action);
  if (integration) return `${sentence(integration[1]!)} ${integration[2] === "connected" ? "connected" : integration[2] === "disconnected" ? "disconnected" : sentence(integration[2]!).toLowerCase()}`;
  return sentence(action);
}

// ── Writes without an entry of their own ────────────────────────────────────

/** Path groups whose second part names the record (POST /v1/finance/pay-runs → finance_pay_run). */
const prefixed = new Set(["finance", "dashboard"]);
/** Path groups that only group routes: the record is the next part. */
const grouping = new Set(["access", "auth", "public", "workers", "mail"]);
/** Path parameters whose value is itself the verb (POST /v1/shifts/:shiftId/:action with action=clock-in). */
const verbParameters = new Set(["action", "switch", "decision", "provider"]);
const notPlural = new Set(["access", "analytics", "status", "news", "business", "address", "class", "bus"]);

const clean = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const isPlural = (segment: string) => /[a-z]s$/i.test(segment) && !/ss$/i.test(segment) && !notPlural.has(segment.toLowerCase());
export function singular(segment: string) {
  const word = clean(segment);
  if (!isPlural(segment)) return word;
  if (/ies$/.test(word)) return `${word.slice(0, -3)}y`;
  if (/(ss|sh|ch|x|us)es$/.test(word)) return word.slice(0, -2);
  return word.slice(0, -1);
}
const verbs: Record<string, string> = { POST: "created", PUT: "updated", PATCH: "updated", DELETE: "deleted" };

export interface RouteDescription { action: string; entityType: string; entityId?: string; }

/**
 * The action and record a write is about, from its route pattern and parameters. `selfId` is the signed-in person, for
 * routes about themselves (/v1/me/…). Returns undefined for a route that names nothing.
 */
export function describeRoute(method: string, routeUrl: string, params: Record<string, unknown> = {}, selfId?: string): RouteDescription | undefined {
  let parts = routeUrl.split("?")[0]!.replace(/^\/v1\/?/, "").split("/").filter(Boolean);
  while (parts.length > 1 && grouping.has(parts[0]!) && !parts[1]!.startsWith(":")) parts = parts.slice(1);
  if (!parts.length || parts[0]!.startsWith(":")) return undefined;
  const value = (part: string) => text(params[part.slice(1)]);
  let entityType: string;
  let entityId: string | undefined;
  let rest: string[];
  if (parts[0] === "me") { entityType = "user"; entityId = selfId; rest = parts.slice(1); }
  else if (prefixed.has(parts[0]!) && parts[1] && !parts[1].startsWith(":")) { entityType = `${parts[0]}_${singular(parts[1])}`; rest = parts.slice(2); }
  else { entityType = singular(parts[0]!); rest = parts.slice(1); }
  // A named collection straight after the record type, with an id: that is the record (/leads/sources/:id → lead_source).
  if (rest.length >= 2 && entityId === undefined && parts[0] !== "me" && !rest[0]!.startsWith(":") && rest[1]!.startsWith(":") && !verbParameters.has(rest[1]!.slice(1))) {
    entityType = `${entityType}_${singular(rest[0]!)}`; entityId = value(rest[1]!) || undefined; rest = rest.slice(2);
  } else if (rest[0]?.startsWith(":") && !verbParameters.has(rest[0].slice(1))) { entityId = value(rest[0]) || undefined; rest = rest.slice(1); }

  const words: string[] = [];
  for (const part of rest) {
    if (part.startsWith(":")) { if (verbParameters.has(part.slice(1)) && value(part)) words.push(clean(value(part))); continue; }
    words.push(singular(part));
  }
  const last = rest.at(-1);
  const lastIsVerb = last !== undefined && (last.startsWith(":") ? verbParameters.has(last.slice(1)) : !isPlural(last));
  const verb = method === "POST" && lastIsVerb ? undefined : verbs[method];
  const action = [words.join("_"), verb].filter(Boolean).join("_") || "changed";
  return { action: `${entityType}.${action}`, entityType, entityId };
}

/** Downloads and exports (GET answers sent as attachments): which record, and whether it was an export or a download. */
export function describeDownload(routeUrl: string, params: Record<string, unknown> = {}, selfId?: string): RouteDescription | undefined {
  const exported = /(export|\.csv)(\/|$)/i.test(routeUrl);
  const base = describeRoute("GET", routeUrl.replace(/\.csv$/i, "").replace(/\/(export|download)$/i, ""), params, selfId);
  if (!base) return undefined;
  const subject = base.action.slice(base.entityType.length + 1).replace(/_?changed$/, "");
  return { ...base, action: `${base.entityType}.${subject ? `${subject}_` : ""}${exported ? "exported" : "downloaded"}` };
}
