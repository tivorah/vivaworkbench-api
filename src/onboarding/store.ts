/**
 * Reads what the "Get set up" checklist is worked out from (see rules.ts), and keeps what people chose: optional steps
 * skipped for the business, and whether each owner or administrator hid the card (migration 0050_onboarding).
 *
 * The database store reads every fact in one round trip. A table that is not there yet (a feature whose migration has
 * not been applied) counts as empty rather than failing the checklist.
 */
import type { FastifyInstance } from "fastify";
import { createDatabaseClient } from "../db/connection.js";
import { MemoryRepository } from "../repositories/index.js";
import type { OnboardingChoices, OnboardingFacts } from "./rules.js";

export interface OnboardingStore {
  close(): Promise<void>;
  facts(organisationId: string, userId: string): Promise<OnboardingFacts>;
  choices(organisationId: string, userId: string): Promise<OnboardingChoices>;
  /** Skip an optional step for the business, or take it back. */
  setSkipped(organisationId: string, step: string, skipped: boolean): Promise<void>;
  /** Hide the checklist from this person's dashboard, or bring it back. */
  setVisibility(organisationId: string, userId: string, visibility: "hidden" | "shown"): Promise<void>;
}

const missingTable = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
const visibilityOf = (value: unknown): OnboardingChoices["visibility"] => (value === "hidden" || value === "shown" ? value : undefined);

export function createPostgresOnboardingStore(databaseUrl: string): OnboardingStore {
  const sql = createDatabaseClient(databaseUrl, 1);
  /** A count from a table that may not exist yet on an older database. */
  const count = async (query: Promise<Array<Record<string, unknown>>>) => {
    try { const [row] = await query; return Number(row?.count ?? 0); } catch (error) { if (missingTable(error)) return 0; throw error; }
  };
  return {
    close: () => sql.end({ timeout: 5 }),
    async facts(organisationId, userId) {
      const [core] = await sql`
        select o.created_at,
          coalesce(f.business_name, '') as business_name, coalesce(f.abn, '') as abn, coalesce(f.payment_details, '') as payment_details,
          (select count(*) from memberships m where m.organisation_id = o.id and m.user_id <> ${userId} and m.status = 'active') as other_members,
          (select count(*) from invitations i where i.organisation_id = o.id and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()) as pending_invitations,
          (select count(*) from employees e where e.organisation_id = o.id and coalesce(e.user_id::text, '') <> ${userId}) as employees,
          (select count(*) from participants p where p.organisation_id = o.id) as participants,
          (select p.id from participants p where p.organisation_id = o.id order by p.created_at, p.id limit 1) as first_participant_id,
          (select count(*) from shifts s where s.organisation_id = o.id) as shifts,
          (select count(*) from support_rates r where r.organisation_id = o.id and r.active and r.rate > 0) as priced_rates,
          (select count(*) from integration_connections c where c.organisation_id = o.id and c.status = 'connected' and c.is_active) as connected_apps,
          (select count(*) from bots b where b.organisation_id = o.id and b.enabled) as bots_on,
          exists (select 1 from audit_events a where a.organisation_id = o.id and a.action = 'mobile.session.created') as mobile
        from organisations o left join finance_settings f on f.organisation_id = o.id
        where o.id = ${organisationId}`;
      if (!core) throw new Error("ORGANISATION_NOT_FOUND");
      // Later features each have their own table; each is read on its own so one missing migration can't hide the rest.
      const [plans, plansWithBudget, publishedPolicies, connectedMailboxes] = await Promise.all([
        count(sql`select count(*) from participant_plans where organisation_id = ${organisationId}`),
        count(sql`select count(*) from participant_plans pp where pp.organisation_id = ${organisationId}
          and (coalesce(pp.total_budget, 0) > 0 or exists (select 1 from plan_budget_lines l where l.plan_id = pp.id and l.allocated > 0))`),
        count(sql`select count(*) from controlled_documents where organisation_id = ${organisationId} and status = 'active'`),
        count(sql`select count(*) from mailboxes where organisation_id = ${organisationId} and status = 'connected'`),
      ]);
      return {
        createdAt: new Date(core.created_at as string).toISOString(),
        businessName: String(core.business_name), abn: String(core.abn), paymentDetails: String(core.payment_details),
        otherMembers: Number(core.other_members), pendingInvitations: Number(core.pending_invitations), employees: Number(core.employees),
        participants: Number(core.participants), firstParticipantId: core.first_participant_id ? String(core.first_participant_id) : undefined, plans, plansWithBudget, shifts: Number(core.shifts), publishedPolicies,
        pricedRates: Number(core.priced_rates), connectedApps: Number(core.connected_apps), connectedMailboxes,
        botsOn: Number(core.bots_on), mobileSignIns: core.mobile ? 1 : 0,
      };
    },
    async choices(organisationId, userId) {
      try {
        const [row] = await sql`select skipped, visibility from onboarding_settings where organisation_id = ${organisationId}`;
        if (!row) return { skipped: [] };
        return { skipped: (row.skipped as string[]) ?? [], visibility: visibilityOf((row.visibility as Record<string, unknown> | null)?.[userId]) };
      } catch (error) { if (missingTable(error)) return { skipped: [] }; throw error; }
    },
    async setSkipped(organisationId, step, skipped) {
      await sql`
        insert into onboarding_settings (organisation_id, skipped) values (${organisationId}, ${skipped ? [step] : []}::text[])
        on conflict (organisation_id) do update set
          skipped = case when ${skipped} then array(select distinct unnest(onboarding_settings.skipped || ${[step]}::text[])) else array_remove(onboarding_settings.skipped, ${step}) end,
          updated_at = now()`;
    },
    async setVisibility(organisationId, userId, visibility) {
      const entry = sql.json({ [userId]: visibility });
      await sql`
        insert into onboarding_settings (organisation_id, visibility) values (${organisationId}, ${entry})
        on conflict (organisation_id) do update set visibility = onboarding_settings.visibility || ${entry}, updated_at = now()`;
    },
  };
}

/** Without a database: facts from the in-memory repository (features with their own stores count as not started). */
export function createMemoryOnboardingStore(repository: MemoryRepository): OnboardingStore {
  const settings = new Map<string, { skipped: Set<string>; visibility: Map<string, "hidden" | "shown"> }>();
  const entry = (organisationId: string) => {
    let found = settings.get(organisationId);
    if (!found) { found = { skipped: new Set(), visibility: new Map() }; settings.set(organisationId, found); }
    return found;
  };
  return {
    close: async () => undefined,
    async facts(organisationId, userId) {
      const [members, invitations, employees, participants, shifts] = await Promise.all([
        repository.listMembers(organisationId), repository.listInvitations(organisationId), repository.listEmployees(organisationId, { limit: 1000 }),
        repository.listParticipants(organisationId, undefined, undefined, { limit: 1000 }), repository.listShifts(organisationId, {}),
      ]);
      return {
        businessName: "", abn: "", paymentDetails: "",
        otherMembers: members.filter((member) => member.userId !== userId && member.status === "active").length,
        pendingInvitations: invitations.length, employees: employees.length, participants: participants.length, firstParticipantId: participants[0]?.id,
        plans: 0, plansWithBudget: 0, shifts: shifts.length, publishedPolicies: 0, pricedRates: 0,
        connectedApps: 0, connectedMailboxes: 0, botsOn: 0, mobileSignIns: 0,
      };
    },
    async choices(organisationId, userId) {
      const found = settings.get(organisationId);
      return { skipped: [...(found?.skipped ?? [])], visibility: found?.visibility.get(userId) };
    },
    async setSkipped(organisationId, step, skipped) { const found = entry(organisationId); if (skipped) found.skipped.add(step); else found.skipped.delete(step); },
    async setVisibility(organisationId, userId, visibility) { entry(organisationId).visibility.set(userId, visibility); },
  };
}

const stores = new WeakMap<object, OnboardingStore>();
export function onboardingStoreFor(app: FastifyInstance): OnboardingStore {
  const key = app.repository as object;
  let store = stores.get(key);
  if (!store) {
    store = app.repository instanceof MemoryRepository || !process.env.DATABASE_URL ? createMemoryOnboardingStore(app.repository as MemoryRepository) : createPostgresOnboardingStore(process.env.DATABASE_URL);
    stores.set(key, store);
    const created = store;
    app.addHook("onClose", async () => { await created.close(); });
  }
  return store;
}
