/**
 * What a business data export contains: one CSV per kind of record, and the files people uploaded.
 *
 * Tenancy is decided here and only here. Every table is read through a scope that the export builder turns into the
 * WHERE clause, with the organisation id as a bound parameter taken from the export request row (never from the
 * download request). Tables without their own organisation column are reached only through a parent table that has one.
 *
 * Secrets never leave: columns whose names look like a password, token, hash, key or encrypted value are dropped by
 * name, binary columns are dropped by type (files go into the files/ folder instead), and tables that exist only to
 * hold credentials or sign-in state (connected mailboxes, Xero and Facebook connections, sign-in codes) are not listed.
 */

export type Scope =
  | { kind: "organisation" }
  /** The organisations table itself: the business's own row. */
  | { kind: "self" }
  /** No organisation column: rows belong to a parent row that has one. */
  | { kind: "parent"; column: string; parent: string };

export interface TableExport {
  /** File name inside the ZIP, without ".csv". */
  file: string;
  table: string;
  /** What the file holds, for the README. */
  about: string;
  scope: Scope;
  /** Columns left out on top of the general rules below. */
  exclude?: string[];
}

export interface CustomExport { file: string; about: string; query: "team" }

export interface FileExport {
  /** Folder inside files/. */
  folder: string;
  table: string;
  about: string;
  /** Column holding the bytes. */
  content: string;
  /** Builds the path inside the folder from the row (no bytes). */
  path: (row: Record<string, unknown>) => string;
  /** Columns read to build the path and decide compression. */
  columns: string[];
  contentType: (row: Record<string, unknown>) => string;
}

const org = { kind: "organisation" } as const;

/** In the order they appear in the README. */
export const tableExports: TableExport[] = [
  { file: "organisation", table: "organisations", about: "Your business: name, ABN, time zone and contact email.", scope: { kind: "self" } },
  { file: "custom-roles", table: "organisation_roles", about: "Custom roles and the permissions each one grants.", scope: org },
  { file: "invitations", table: "invitations", about: "Invitations to join the business (the invitation links themselves are not included).", scope: org },

  { file: "participants", table: "participants", about: "Participants.", scope: org },
  { file: "participant-plans", table: "participant_plans", about: "NDIS plans for each participant.", scope: org },
  { file: "plan-budgets", table: "plan_budget_lines", about: "Budget lines for each plan.", scope: org },
  { file: "participant-representatives", table: "participant_representatives", about: "Nominees, guardians and other contacts for participants.", scope: org },
  { file: "participant-consents", table: "participant_consents", about: "Consents recorded for participants.", scope: org },
  { file: "participant-notes", table: "participant_notes", about: "Case notes on participant records.", scope: org },
  { file: "participant-billing", table: "participant_billing", about: "Who pays for each participant's supports.", scope: org },
  { file: "participant-documents", table: "participant_documents", about: "Documents on participant records (the files are in files/participants).", scope: org },
  { file: "service-agreements", table: "service_agreements", about: "Service agreements.", scope: org },
  { file: "referrals", table: "referrals", about: "Referrals received.", scope: org },

  { file: "employees", table: "employees", about: "Workers and other staff.", scope: org },
  { file: "employee-pay", table: "employee_pay", about: "Pay rate and classification for each worker.", scope: org },
  { file: "worker-credentials", table: "worker_credentials", about: "Worker checks and credentials (screening, first aid, licences) with expiry dates.", scope: org },
  { file: "worker-availability", table: "worker_availability", about: "When each worker is available.", scope: org },
  { file: "worker-leave", table: "worker_leave", about: "Leave and unavailability.", scope: org },

  { file: "roster-shifts", table: "shifts", about: "Every rostered shift.", scope: org },
  { file: "support-schedules", table: "support_schedules", about: "Repeating schedules that create shifts.", scope: org },
  { file: "schedule-skips", table: "schedule_skips", about: "Days skipped on repeating schedules.", scope: org },
  { file: "shift-offers", table: "shift_offers", about: "Open shifts offered to workers and their answers.", scope: org },
  { file: "timesheets", table: "shift_billing", about: "Timesheet approval, invoice and pay run for each shift.", scope: org },
  { file: "shift-claims", table: "shift_claims", about: "Travel and expense claims on shifts.", scope: org },
  { file: "shift-claim-receipts", table: "shift_claim_receipts", about: "Receipts attached to claims (the files are in files/claim-receipts).", scope: org },
  { file: "shift-notes", table: "shift_notes", about: "Shift notes and progress notes (voice recordings are in files/shift-note-audio).", scope: org },

  { file: "incidents", table: "incidents", about: "Incident reports.", scope: org },
  { file: "incident-updates", table: "incident_updates", about: "Updates, investigation notes and actions on incidents.", scope: org },

  { file: "policies", table: "controlled_documents", about: "Policies, procedures and other controlled documents.", scope: org },
  { file: "policy-versions", table: "controlled_document_versions", about: "Each version of each policy (the files are in files/policies).", scope: org },
  { file: "policy-acknowledgements", table: "document_acknowledgements", about: "Who opened and acknowledged each policy version.", scope: org },

  { file: "homes", table: "homes", about: "Homes and SIL/SDA properties.", scope: org },
  { file: "home-rooms", table: "home_rooms", about: "Rooms in each home.", scope: org },
  { file: "home-residencies", table: "home_residencies", about: "Who lives in which room, and when.", scope: org },
  { file: "home-notes", table: "home_notes", about: "Notes about homes.", scope: org },
  { file: "home-documents", table: "home_documents", about: "Documents for homes (the files are in files/homes).", scope: org },

  { file: "leads", table: "leads", about: "Enquiries from potential participants.", scope: org },
  { file: "lead-messages", table: "lead_messages", about: "Messages sent to and received from enquiries.", scope: org },
  { file: "lead-stage-changes", table: "lead_stage_changes", about: "How each enquiry moved through your pipeline.", scope: org },
  // Settings can hold the key a Google Ads form uses to post leads, and token is the address of a website form.
  { file: "lead-sources", table: "lead_sources", about: "Where enquiries come from (form addresses and keys are not included).", scope: org, exclude: ["settings", "last_error"] },
  { file: "lead-settings", table: "lead_settings", about: "Services, service area and reply settings for enquiries.", scope: org },
  { file: "lead-ad-spend", table: "lead_ad_spend", about: "Advertising spend recorded against enquiries.", scope: org },

  { file: "jobs", table: "jobs", about: "Job ads.", scope: org },
  { file: "job-screening", table: "job_screening", about: "Screening criteria and questions for each job.", scope: org },
  { file: "job-application-settings", table: "job_application_settings", about: "What each job's application form asks for.", scope: org },
  { file: "candidates", table: "candidates", about: "Job applicants.", scope: org },
  { file: "candidate-assessments", table: "candidate_assessments", about: "How each applicant was assessed against the job.", scope: org },
  { file: "candidate-emails", table: "candidate_emails", about: "Emails sent to applicants.", scope: org },
  { file: "candidate-documents", table: "candidate_documents", about: "Resumes and other applicant files (the files are in files/recruitment).", scope: org },

  { file: "invoices", table: "invoices", about: "Invoices and claims.", scope: org },
  { file: "invoice-lines", table: "invoice_lines", about: "Line items on each invoice.", scope: { kind: "parent", column: "invoice_id", parent: "invoices" } },
  { file: "support-rates", table: "support_rates", about: "Your support items and rates.", scope: org },
  { file: "finance-settings", table: "finance_settings", about: "Invoice numbering, payment terms and payroll settings.", scope: org },
  { file: "pay-periods", table: "pay_periods", about: "Pay runs.", scope: org },
  { file: "payroll-lines", table: "payroll_lines", about: "Each worker's pay in each pay run.", scope: org },

  { file: "tasks", table: "tasks", about: "Tasks on the dashboard.", scope: org },
  { file: "appointments", table: "appointments", about: "Appointments on the dashboard.", scope: org },
  { file: "announcements", table: "announcements", about: "Announcements to the team.", scope: org },
  { file: "bots", table: "bots", about: "Bots and how they are set up.", scope: org },
  { file: "bot-runs", table: "bot_runs", about: "What each bot found and did.", scope: org },
  { file: "activity-log", table: "audit_events", about: "The activity log: who changed what, and when.", scope: org },
];

/** Rows that need a join, written by hand. */
export const customExports: CustomExport[] = [
  { file: "team-members", about: "Everyone with a sign-in to the business: name, email, role and status (no passwords).", query: "team" },
];

const ext = (contentType: unknown) => ({ "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/aac": "aac" } as Record<string, string>)[String(contentType ?? "").split(";")[0]!.trim()] ?? "audio";
const named = (id: unknown, name: unknown) => `${String(id)}-${String(name ?? "file")}`;

export const fileExports: FileExport[] = [
  { folder: "participants", table: "participant_documents", about: "Participant documents, in a folder per participant id.", content: "content", columns: ["id", "participant_id", "name", "content_type"], path: (row) => `${row.participant_id}/${named(row.id, row.name)}`, contentType: (row) => String(row.content_type ?? "") },
  { folder: "homes", table: "home_documents", about: "Home documents, in a folder per home id.", content: "content", columns: ["id", "home_id", "name", "content_type"], path: (row) => `${row.home_id}/${named(row.id, row.name)}`, contentType: (row) => String(row.content_type ?? "") },
  { folder: "policies", table: "controlled_document_versions", about: "Policy files, in a folder per policy id, one file per version.", content: "content", columns: ["id", "document_id", "version_no", "file_name", "content_type"], path: (row) => `${row.document_id}/v${row.version_no}-${String(row.file_name ?? "file")}`, contentType: (row) => String(row.content_type ?? "") },
  { folder: "recruitment", table: "candidate_documents", about: "Applicant files, in a folder per candidate id.", content: "content", columns: ["id", "candidate_id", "file_name", "content_type"], path: (row) => `${row.candidate_id}/${named(row.id, row.file_name)}`, contentType: (row) => String(row.content_type ?? "") },
  { folder: "claim-receipts", table: "shift_claim_receipts", about: "Claim receipts, named by claim id.", content: "content", columns: ["claim_id", "file_name", "content_type"], path: (row) => named(row.claim_id, row.file_name), contentType: (row) => String(row.content_type ?? "") },
  { folder: "shift-note-audio", table: "shift_notes", about: "Voice recordings behind shift notes, named by shift note id.", content: "audio", columns: ["id", "audio_content_type"], path: (row) => `${row.id}.${ext(row.audio_content_type)}`, contentType: (row) => String(row.audio_content_type ?? "") },
];

/**
 * Column names that are never exported from any table: passwords, tokens, hashes, keys, encrypted or sealed values,
 * and payment-provider identifiers.
 */
const secretColumn = /(password|token|secret|hash|encrypted|sealed|signature_key|api_key|private_key|^key$|_key$|^stripe_|payment_method)/i;

/** The columns of a table that may be exported, from the database's own description of it. */
export function exportableColumns(spec: Pick<TableExport, "exclude">, columns: Array<{ name: string; type: string }>) {
  const excluded = new Set(spec.exclude ?? []);
  return columns.filter((column) => column.type !== "bytea" && !secretColumn.test(column.name) && !excluded.has(column.name)).map((column) => column.name);
}

/** Only plain lower-case SQL names are ever put into a statement. */
export const identifier = (name: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unexpected SQL name: ${name}`);
  return `"${name}"`;
};

/**
 * The WHERE clause for a table: the organisation id is always parameter $1. Nothing else decides which rows are read.
 */
export function scopeClause(spec: Pick<TableExport, "scope">) {
  switch (spec.scope.kind) {
    case "organisation": return `"organisation_id" = $1`;
    case "self": return `"id" = $1`;
    case "parent": return `${identifier(spec.scope.column)} in (select "id" from ${identifier(spec.scope.parent)} where "organisation_id" = $1)`;
  }
}

/** Whether a file type is already compressed, so deflating it again would only cost time. */
export function alreadyCompressed(contentType: string) {
  return /^(image\/(png|jpe?g|webp|gif)|audio\/|video\/|application\/(pdf|zip|gzip|vnd\.openxmlformats))/i.test(contentType);
}

/** One CSV cell: quoted when needed, and never read as a formula by a spreadsheet. */
export function csvValue(value: unknown): string {
  let text: string;
  if (value === null || value === undefined) text = "";
  else if (value instanceof Date) text = Number.isNaN(value.getTime()) ? "" : value.toISOString();
  else if (Array.isArray(value)) text = value.every((item) => item === null || ["string", "number", "boolean"].includes(typeof item)) ? value.map((item) => String(item ?? "")).join("; ") : JSON.stringify(value);
  else if (typeof value === "object") text = JSON.stringify(value);
  else text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const csvLine = (values: unknown[]) => `${values.map(csvValue).join(",")}\r\n`;
