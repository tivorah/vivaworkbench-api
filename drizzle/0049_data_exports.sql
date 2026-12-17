-- Export all business data: an owner asks for a copy of everything their business holds, as a ZIP of CSV files plus
-- the uploaded files. Each request is one row. The ZIP itself is never stored: it is built from the database while it
-- downloads, through a signed link that names this row. The row says whose business it is, who asked, until when the
-- link works and how many times it has been used, and lets an owner cancel a link before it runs out.
create table if not exists data_exports (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references organisations(id) on delete cascade,
  requested_by uuid not null references users(id) on delete cascade,
  include_files boolean not null default true,
  status text not null default 'ready' check (status in ('ready', 'revoked')),
  expires_at timestamptz not null,
  downloads integer not null default 0,
  last_downloaded_at timestamptz,
  email_status text,
  created_at timestamptz not null default now()
);
--> statement-breakpoint
create index if not exists data_exports_organisation_created on data_exports (organisation_id, created_at desc);
