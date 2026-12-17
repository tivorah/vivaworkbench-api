-- App-wide audit log: who did what, when, across the whole business, for NDIS auditors and owners.
-- audit_events (from 0000) already holds every recorded change; this update makes it the business's audit log:
--  * the person's name as it was at the time (kept when their sign-in is later merged or closed),
--  * a plain-language summary, the fields that changed, and the browser or app that made the request,
--  * append-only: rows can be added, never changed or removed (a trigger refuses UPDATE, DELETE and TRUNCATE).
-- The link from actor_user_id to users is dropped so that closing or merging a sign-in cannot rewrite history
-- (ON DELETE SET NULL, and the sign-in merge, would otherwise update old rows). The id and the name snapshot stay.
alter table audit_events add column if not exists actor_name text;
--> statement-breakpoint
alter table audit_events add column if not exists summary text;
--> statement-breakpoint
alter table audit_events add column if not exists changes jsonb;
--> statement-breakpoint
alter table audit_events add column if not exists user_agent text;
--> statement-breakpoint
-- Names for the history already recorded, while rows can still be written to.
update audit_events a set actor_name = nullif(trim(concat_ws(' ', u.first_name, u.last_name)), '')
  from users u where u.id = a.actor_user_id and a.actor_name is null;
--> statement-breakpoint
alter table audit_events drop constraint if exists audit_events_actor_user_id_users_id_fk;
--> statement-breakpoint
-- The audit page: newest first within a business, paged by (created_at, id).
create index if not exists audit_events_org_created_id_idx on audit_events (organisation_id, created_at desc, id desc);
--> statement-breakpoint
-- Filtering by who did it.
create index if not exists audit_events_org_actor_created_idx on audit_events (organisation_id, actor_user_id, created_at desc);
--> statement-breakpoint
create or replace function audit_events_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'audit_events is append-only: % is not allowed', tg_op using errcode = 'insufficient_privilege';
end
$$;
--> statement-breakpoint
drop trigger if exists audit_events_no_update_or_delete on audit_events;
--> statement-breakpoint
create trigger audit_events_no_update_or_delete before update or delete on audit_events
  for each row execute function audit_events_append_only();
--> statement-breakpoint
drop trigger if exists audit_events_no_truncate on audit_events;
--> statement-breakpoint
create trigger audit_events_no_truncate before truncate on audit_events
  for each statement execute function audit_events_append_only();
