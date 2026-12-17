-- The "Get set up" checklist for new businesses. Whether each step is done is worked out from the business's own records
-- (see src/onboarding); only what a person chose is kept here: optional steps the business skipped, and whether each
-- owner or administrator hid the checklist from their dashboard or brought it back.
CREATE TABLE IF NOT EXISTS onboarding_settings (
  organisation_id uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  -- Optional steps the business said it does not need (step ids, e.g. 'integrations', 'bot').
  skipped text[] NOT NULL DEFAULT '{}',
  -- Per person: user id -> 'hidden' | 'shown'. People with no entry see it while the business is new and unfinished.
  visibility jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
