/**
 * The "Get set up" checklist for a new business: which steps there are, and whether each is done, worked out from the
 * business's own records (never ticked by hand). Pure, so the database store, the in-memory store and the tests agree.
 *
 * Only steps the app can really do are listed. The business details step asks for the name and ABN that go on invoices
 * (Accounting › Set-up); VivaWorkbench has no field for an NDIS registration number, address or logo yet, so those are
 * not asked for.
 */

export const onboardingStepIds = [
  "business", "team", "participant", "plan", "shift", "policies", "invoicing", "mobile", "integrations", "bot", "subscription",
] as const;
export type OnboardingStepId = typeof onboardingStepIds[number];
/** Steps a business may say it does not need. The rest go away only by being done. */
export const optionalSteps: readonly OnboardingStepId[] = ["integrations", "bot", "subscription"];

/** What the checklist is worked out from: counts and flags read from the business's records. */
export interface OnboardingFacts {
  /** When the business signed up. */
  createdAt?: string;
  businessName: string;
  abn: string;
  paymentDetails: string;
  /** Other people who can sign in (active, not counting the asker), and invitations still open. */
  otherMembers: number;
  pendingInvitations: number;
  /** Worker records on the Workforce page. */
  employees: number;
  participants: number;
  /** The longest-standing participant, whose record a plan is added on. */
  firstParticipantId?: string;
  /** NDIS plans, and how many of them have a budget (category lines or a total). */
  plans: number;
  plansWithBudget: number;
  shifts: number;
  /** Policies published (live) on the register. */
  publishedPolicies: number;
  /** Support rates with an amount. */
  pricedRates: number;
  /** Connected accounting (Xero) or mailboxes. */
  connectedApps: number;
  connectedMailboxes: number;
  botsOn: number;
  /** Times anyone in the business signed in on the mobile app. */
  mobileSignIns: number;
  /** The business's subscription, when billing is running: whether a plan has been chosen and trial days left. */
  subscription?: { chosen: boolean; trialDaysLeft: number };
}

/** What a person chose: optional steps skipped for the business, and whether they hid the card or brought it back. */
export interface OnboardingChoices { skipped: string[]; visibility?: "hidden" | "shown" }

/**
 * Where a step is done in the web app: a page, and the address options that page reads (`#/finance?tab=setup`,
 * `#/participants?id=…&tab=plan`, `?action=…` to open its "Add" form).
 */
export interface StepLink { page: string; params?: Record<string, string> }

export interface OnboardingStep {
  id: OnboardingStepId;
  title: string;
  /** One line: what is still needed, or what was found. */
  detail: string;
  optional: boolean;
  status: "done" | "todo" | "skipped";
  link: StepLink;
  /** The button on the step. */
  cta: string;
  /** Whether the mobile app can do this step itself (others open the web app). */
  mobile: boolean;
}

export interface Onboarding {
  steps: OnboardingStep[];
  /** Required steps done, out of the required steps. */
  done: number;
  total: number;
  percent: number;
  /** Every required step is done (optional ones may still be open). */
  complete: boolean;
  /** Whether the card should be on this person's dashboard. */
  visible: boolean;
  /** Whether the person hid it (it can be brought back from the dashboard's Customise menu). */
  hidden: boolean;
  /** The business signed up recently enough to be shown the checklist without asking. */
  isNew: boolean;
}

/** A business counts as new for this long after signing up: the 30-day trial, with room to finish. */
export const NEW_BUSINESS_DAYS = 45;
const DAY = 86_400_000;

const plural = (count: number, word: string, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;

export function buildOnboarding(facts: OnboardingFacts, choices: OnboardingChoices, now = new Date()): Onboarding {
  const skipped = new Set(choices.skipped);
  const missingBusiness = [!facts.businessName.trim() && "business name", !facts.abn.trim() && "ABN"].filter(Boolean) as string[];
  const team = facts.otherMembers + facts.pendingInvitations + facts.employees;
  const missingInvoicing = [facts.pricedRates === 0 && "a support rate", !facts.paymentDetails.trim() && "payment details"].filter(Boolean) as string[];
  const apps = facts.connectedApps + facts.connectedMailboxes;

  const raw: Array<Omit<OnboardingStep, "status" | "optional"> & { done: boolean }> = [
    { id: "business", title: "Add your business details", done: missingBusiness.length === 0,
      detail: missingBusiness.length ? `Your ${missingBusiness.join(" and ")} go on every invoice.` : `${facts.businessName.trim()} · ABN ${facts.abn.trim()}`,
      link: { page: "finance", params: { tab: "setup" } }, cta: "Add details", mobile: false },
    { id: "team", title: "Add your team", done: team > 0,
      detail: team > 0 ? [facts.otherMembers && plural(facts.otherMembers, "person", "people") + " signed in", facts.pendingInvitations && plural(facts.pendingInvitations, "invitation") + " sent", facts.employees && plural(facts.employees, "worker") + " on file"].filter(Boolean).join(" · ") : "Invite your managers and add your support workers.",
      link: { page: "people", params: { action: "add-worker" } }, cta: "Add a worker", mobile: true },
    { id: "participant", title: "Add your first participant", done: facts.participants > 0,
      detail: facts.participants ? `${plural(facts.participants, "participant")} on file` : "The people you support, with their NDIS number and needs.",
      link: { page: "participants", params: { action: "add-participant" } }, cta: "Add participant", mobile: false },
    { id: "plan", title: "Add an NDIS plan and budget", done: facts.plansWithBudget > 0,
      detail: facts.plansWithBudget ? `${plural(facts.plansWithBudget, "plan")} with a budget` : facts.plans ? "Your plan has no budget yet: add how much each support category has." : "Plan dates and budget per category, so spending is tracked.",
      link: facts.firstParticipantId ? { page: "participants", params: { id: facts.firstParticipantId, tab: "plan" } } : { page: "participants", params: { action: "add-participant" } },
      cta: facts.plans ? "Add budget" : facts.firstParticipantId ? "Add plan" : "Add a participant first", mobile: false },
    { id: "shift", title: "Create your first shift", done: facts.shifts > 0,
      detail: facts.shifts ? `${plural(facts.shifts, "shift")} on the roster` : "Put a support on the roster and give it to a worker.",
      link: { page: "roster", params: { action: "create-shift" } }, cta: "Create shift", mobile: false },
    { id: "policies", title: "Publish your policies", done: facts.publishedPolicies > 0,
      detail: facts.publishedPolicies ? `${plural(facts.publishedPolicies, "policy", "policies")} published` : "Upload your policies so your team can read and confirm them.",
      link: { page: "documents", params: { action: "add-policy" } }, cta: "Add policy", mobile: false },
    { id: "invoicing", title: "Set up invoicing", done: missingInvoicing.length === 0,
      detail: missingInvoicing.length ? `Add ${missingInvoicing.join(" and ")} so invoices can go out.` : `${plural(facts.pricedRates, "support rate")} and payment details ready`,
      link: { page: "finance", params: { tab: "setup" } }, cta: "Set up invoicing", mobile: false },
    { id: "mobile", title: "Get the mobile app", done: facts.mobileSignIns > 0,
      detail: facts.mobileSignIns ? "Your team has signed in on the app" : "Workers clock in, write notes and report incidents from their phone.",
      link: { page: "dashboard", params: { action: "get-app" } }, cta: "How to get it", mobile: true },
    { id: "integrations", title: "Connect Xero or your mailbox", done: apps > 0,
      detail: apps ? [facts.connectedApps && plural(facts.connectedApps, "app"), facts.connectedMailboxes && plural(facts.connectedMailboxes, "mailbox", "mailboxes")].filter(Boolean).join(" and ") + " connected" : "Send invoices to Xero and bring enquiries into VivaWorkbench.",
      link: { page: "integrations" }, cta: "Connect", mobile: false },
    { id: "bot", title: "Switch on a bot", done: facts.botsOn > 0,
      detail: facts.botsOn ? `${plural(facts.botsOn, "bot")} at work` : "Bots chase timesheets, fill open shifts and check notes for you.",
      link: { page: "bots" }, cta: "Meet the bots", mobile: true },
    ...(facts.subscription ? [{ id: "subscription" as const, title: "Choose your plan", done: facts.subscription.chosen,
      detail: facts.subscription.chosen ? "Your plan is active" : facts.subscription.trialDaysLeft > 0 ? `${plural(facts.subscription.trialDaysLeft, "day")} left of your free trial.` : "Your free trial has ended: choose a plan to keep adding work.",
      link: { page: "settings", params: { tab: "billing" } }, cta: "Choose a plan", mobile: false }] : []),
  ];

  const steps: OnboardingStep[] = raw.map(({ done, ...step }) => {
    const optional = optionalSteps.includes(step.id);
    return { ...step, optional, status: done ? "done" : optional && skipped.has(step.id) ? "skipped" : "todo" };
  });
  const required = steps.filter((step) => !step.optional);
  const doneCount = required.filter((step) => step.status === "done").length;
  const complete = doneCount === required.length;
  const created = facts.createdAt ? Date.parse(facts.createdAt) : Number.NaN;
  const isNew = Number.isNaN(created) || now.getTime() - created < NEW_BUSINESS_DAYS * DAY;
  const hidden = choices.visibility === "hidden";
  return {
    steps,
    done: doneCount,
    total: required.length,
    percent: required.length ? Math.round((doneCount / required.length) * 100) : 100,
    complete,
    visible: choices.visibility === "shown" || (!hidden && isNew && !complete),
    hidden,
    isNew,
  };
}
