import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organisations } from "./organisations.js";

/**
 * The business's audit log. Append-only (migration 0048 adds a trigger that refuses UPDATE, DELETE and TRUNCATE).
 * `actorUserId` is not a foreign key: closing or merging a sign-in must not rewrite history, so the person's name
 * at the time is kept in `actorName`.
 */
export const auditEvents = pgTable("audit_events", {
  id: uuid("id").primaryKey().defaultRandom(), organisationId: uuid("organisation_id").references(() => organisations.id, { onDelete: "restrict" }),
  actorUserId: uuid("actor_user_id"), actorName: text("actor_name"), action: text("action").notNull(), entityType: text("entity_type").notNull(),
  entityId: text("entity_id"), summary: text("summary"), changes: jsonb("changes").$type<Record<string, unknown>>(),
  requestId: text("request_id"), ipAddress: text("ip_address"), userAgent: text("user_agent"), metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  index("audit_events_org_created_idx").on(table.organisationId, table.createdAt),
  index("audit_events_org_entity_created_idx").on(table.organisationId, table.entityType, table.entityId, table.createdAt.desc()),
  index("audit_events_org_created_id_idx").on(table.organisationId, table.createdAt.desc(), table.id.desc()),
  index("audit_events_org_actor_created_idx").on(table.organisationId, table.actorUserId, table.createdAt.desc()),
]);
