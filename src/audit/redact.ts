/**
 * What may go into the audit log. Secrets (passwords, tokens, one-time codes, keys, hashes) never do, whatever the
 * caller passes. Free text such as case notes is not copied either: entries name the fields that changed, and keep
 * values only for short, plain facts (a status, a role, a date, an id) that say what happened without repeating records.
 */
import type { AuditChanges } from "../domain.js";

/** Field names whose values are secret. The name may be logged ("password changed"), never the value. */
const SECRET_KEY = /pass(word|phrase|code)?$|^pass|token|secret|hash|salt|sealed|cookie|authori[sz]ation|signature|api_?key|private_?key|^key$|otp|code$|^code|cvc|cvv|card_?number|iban|bsb|account_?number|tfn|tax_?file/i;
/** Values copied into `changes.after` for these fields only, and only when short and plain. */
const PLAIN_VALUE_KEY = /^(status|stage|role|roleName|baseRole|customRoleId|plan|interval|kind|category|severity|priority|enabled|active|paused|requireTwoStep|emailCode|decision|action|management|version|granted|purpose|relationship|isPrimary|startsAt|endsAt|startsOn|endsOn|dueAt|dueOn|occursOn|effectiveAt|from|to|days|seats|title|name|label|reference|provider|entity|employeeId|participantId|shiftId|homeId|roomId|jobId|planId|agreementId|documentId|userId|ownerUserId|folder|read|starred|switch|reason|channel|type|frequency|weekday|weekdays|time|timeZone|hours|minutes|amount|rate|totalBudget|mobile)$/;

const MAX_STRING = 400;
const MAX_ARRAY = 40;
const MAX_KEYS = 60;
const MAX_DEPTH = 4;
const MAX_JSON = 8_000;

export const isSecretKey = (key: string) => SECRET_KEY.test(key);
const plainObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date) && !Buffer.isBuffer(value);

/** A copy that is safe to store: secret values replaced, long strings clipped, deep or huge structures cut short. */
export function scrub(value: unknown, depth = 0, key = ""): unknown {
  if (key && isSecretKey(key) && value !== null && typeof value !== "boolean" && value !== undefined) return "[redacted]";
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string") return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING - 1)}…` : value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `[${value.length} bytes]`;
  if (depth >= MAX_DEPTH) return Array.isArray(value) ? `[${value.length} items]` : "[…]";
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY).map((item) => scrub(item, depth + 1));
    return value.length > MAX_ARRAY ? [...items, `… ${value.length - MAX_ARRAY} more`] : items;
  }
  if (plainObject(value)) {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined && typeof entry !== "function");
    return Object.fromEntries(entries.slice(0, MAX_KEYS).map(([name, entry]) => [name, scrub(entry, depth + 1, name)]));
  }
  return String(value).slice(0, MAX_STRING);
}

/** Metadata for an entry: scrubbed, and replaced by a note if it is still too large to keep. */
export function scrubMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata) return {};
  const clean = scrub(metadata) as Record<string, unknown>;
  const size = JSON.stringify(clean).length;
  return size > MAX_JSON ? { truncated: true, fields: Object.keys(clean).slice(0, MAX_KEYS) } : clean;
}

const plainValue = (value: unknown) => value === null || typeof value === "boolean" || typeof value === "number" || (typeof value === "string" && value.length <= 120);

/** Changes as stored: field names always; before/after values only for plain fields, never secrets. */
export function scrubChanges(changes: AuditChanges | undefined): AuditChanges | undefined {
  if (!changes) return undefined;
  const keep = (values: Record<string, unknown> | undefined) => {
    if (!values) return undefined;
    const kept = Object.fromEntries(Object.entries(values).filter(([name, value]) => PLAIN_VALUE_KEY.test(name) && !isSecretKey(name) && (plainValue(value) || (Array.isArray(value) && value.length <= 20 && value.every((item) => typeof item === "string" && item.length <= 80)))).slice(0, MAX_KEYS));
    return Object.keys(kept).length ? kept : undefined;
  };
  const fields = changes.fields?.filter((field) => typeof field === "string").slice(0, MAX_KEYS);
  const before = keep(changes.before);
  const after = keep(changes.after);
  if (!fields?.length && !before && !after) return undefined;
  return { ...(fields?.length ? { fields } : {}), ...(before ? { before } : {}), ...(after ? { after } : {}) };
}

/** What a request body changed: every field name, and the values of plain fields (statuses, roles, dates, ids). */
export function changesFromBody(body: unknown): AuditChanges | undefined {
  if (!plainObject(body)) return undefined;
  const fields = Object.keys(body).filter((name) => body[name] !== undefined).slice(0, MAX_KEYS);
  if (!fields.length) return undefined;
  const after: Record<string, unknown> = {};
  for (const name of fields) {
    const value = body[name];
    if (!PLAIN_VALUE_KEY.test(name) || isSecretKey(name)) continue;
    if (plainValue(value)) after[name] = value;
    else if (Array.isArray(value) && value.length <= 20 && value.every((item) => typeof item === "string" && item.length <= 80)) after[name] = value;
  }
  return { fields, ...(Object.keys(after).length ? { after } : {}) };
}

/** Before and after for the fields that differ between two versions of a record (plain values only; see scrubChanges). */
export function diff(before: Record<string, unknown>, after: Record<string, unknown>, fields = Object.keys(after)): AuditChanges | undefined {
  const changed = fields.filter((field) => JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null));
  if (!changed.length) return undefined;
  return scrubChanges({ fields: changed, before: Object.fromEntries(changed.map((field) => [field, before[field] ?? null])), after: Object.fromEntries(changed.map((field) => [field, after[field] ?? null])) });
}
