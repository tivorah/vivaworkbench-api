import assert from "node:assert/strict";
import test from "node:test";
import type { LightMyRequestResponse } from "fastify";
import { buildApp } from "../app.js";
import { gate } from "../billing/logic.js";
import { MemoryRepository } from "../repositories/index.js";
import { buildOnboarding, NEW_BUSINESS_DAYS, type OnboardingFacts } from "./rules.js";

const secret = "test-secret-that-is-long-enough-1234";
const cookieFrom = (response: LightMyRequestResponse) => response.headers["set-cookie"]?.toString().split(";")[0] ?? "";
const workspace = (email: string, organisationName: string) => ({ organisationName, firstName: "Olive", lastName: "Owner", email, password: "SecurePass123!" });
const now = new Date("2026-12-18T00:00:00.000Z");
const blank: OnboardingFacts = {
  createdAt: "2026-12-10T00:00:00.000Z", businessName: "", abn: "", paymentDetails: "", otherMembers: 0, pendingInvitations: 0, employees: 0,
  participants: 0, plans: 0, plansWithBudget: 0, shifts: 0, publishedPolicies: 0, pricedRates: 0, connectedApps: 0, connectedMailboxes: 0, botsOn: 0, mobileSignIns: 0,
};
const statusOf = (facts: Partial<OnboardingFacts>, skipped: string[] = []) =>
  Object.fromEntries(buildOnboarding({ ...blank, ...facts }, { skipped }, now).steps.map((step) => [step.id, step.status]));

test("onboarding: a brand-new business starts with every step to do and the card showing", () => {
  const view = buildOnboarding(blank, { skipped: [] }, now);
  assert.deepEqual(view.steps.map((step) => step.id), ["business", "team", "participant", "plan", "shift", "policies", "invoicing", "mobile", "integrations", "bot"]);
  assert.deepEqual([view.done, view.total, view.percent, view.complete, view.visible, view.isNew], [0, 8, 0, false, true, true]);
  assert.ok(view.steps.every((step) => step.status === "todo"));
  assert.deepEqual(view.steps.filter((step) => step.optional).map((step) => step.id), ["integrations", "bot"]);
  assert.deepEqual(view.steps.find((step) => step.id === "shift")?.link, { page: "roster", params: { action: "create-shift" } });
  assert.deepEqual(view.steps.find((step) => step.id === "business")?.link, { page: "finance", params: { tab: "setup" } });
});

test("onboarding: each step is ticked by the business's own records", () => {
  assert.equal(statusOf({ businessName: "Fresh Start Care" }).business, "todo", "the ABN is still needed");
  assert.match(buildOnboarding({ ...blank, businessName: "Fresh Start Care" }, { skipped: [] }, now).steps[0]!.detail, /ABN/);
  assert.equal(statusOf({ businessName: "Fresh Start Care", abn: "12 345 678 901" }).business, "done");
  for (const team of [{ otherMembers: 1 }, { pendingInvitations: 1 }, { employees: 2 }]) assert.equal(statusOf(team).team, "done");
  assert.equal(statusOf({ participants: 1 }).participant, "done");
  assert.equal(statusOf({ plans: 1 }).plan, "todo", "a plan without a budget is not finished");
  assert.equal(statusOf({ plans: 1, plansWithBudget: 1 }).plan, "done");
  assert.equal(statusOf({ shifts: 3 }).shift, "done");
  assert.equal(statusOf({ publishedPolicies: 1 }).policies, "done");
  assert.equal(statusOf({ pricedRates: 1 }).invoicing, "todo", "payment details are still needed");
  assert.equal(statusOf({ pricedRates: 1, paymentDetails: "BSB 000-000 Acc 1234" }).invoicing, "done");
  assert.equal(statusOf({ mobileSignIns: 1 }).mobile, "done");
  assert.equal(statusOf({ connectedMailboxes: 1 }).integrations, "done");
  assert.equal(statusOf({ botsOn: 1 }).bot, "done");
});

test("onboarding: the plan step opens the first participant's Plan tab, or asks for a participant first", () => {
  const without = buildOnboarding(blank, { skipped: [] }, now).steps.find((step) => step.id === "plan")!;
  assert.deepEqual([without.link, without.cta], [{ page: "participants", params: { action: "add-participant" } }, "Add a participant first"]);
  const withOne = buildOnboarding({ ...blank, participants: 1, firstParticipantId: "p-1" }, { skipped: [] }, now).steps.find((step) => step.id === "plan")!;
  assert.deepEqual([withOne.link, withOne.cta], [{ page: "participants", params: { id: "p-1", tab: "plan" } }, "Add plan"]);
});

test("onboarding: only optional steps can be skipped, and skipping doesn't count as done", () => {
  const statuses = statusOf({}, ["bot", "integrations", "shift"]);
  assert.deepEqual([statuses.bot, statuses.integrations, statuses.shift], ["skipped", "skipped", "todo"]);
  assert.equal(statusOf({ botsOn: 1 }, ["bot"]).bot, "done", "doing a skipped step still ticks it");
  const view = buildOnboarding(blank, { skipped: ["bot", "integrations"] }, now);
  assert.equal(view.done, 0);
});

test("onboarding: the plan step appears with billing, counts as optional and says how much trial is left", () => {
  const trial = buildOnboarding({ ...blank, subscription: { chosen: false, trialDaysLeft: 12 } }, { skipped: [] }, now).steps.find((step) => step.id === "subscription")!;
  assert.deepEqual([trial.optional, trial.status, trial.detail], [true, "todo", "12 days left of your free trial."]);
  assert.equal(buildOnboarding({ ...blank, subscription: { chosen: true, trialDaysLeft: 0 } }, { skipped: [] }, now).steps.at(-1)!.status, "done");
});

test("onboarding: percent and completion count required steps only; the card leaves when done, old or hidden", () => {
  const allDone: Partial<OnboardingFacts> = { businessName: "A", abn: "1", otherMembers: 1, participants: 1, plans: 1, plansWithBudget: 1, shifts: 1, publishedPolicies: 1, pricedRates: 1, paymentDetails: "x", mobileSignIns: 0 };
  const most = buildOnboarding({ ...blank, ...allDone }, { skipped: [] }, now);
  assert.deepEqual([most.done, most.total, most.percent, most.complete, most.visible], [7, 8, 88, false, true]);
  const done = buildOnboarding({ ...blank, ...allDone, mobileSignIns: 1 }, { skipped: [] }, now);
  assert.deepEqual([done.percent, done.complete, done.visible], [100, true, false], "optional steps left open don't hold it back");
  const old = new Date(Date.parse(blank.createdAt!) + (NEW_BUSINESS_DAYS + 1) * 86_400_000);
  assert.deepEqual([buildOnboarding(blank, { skipped: [] }, old).visible, buildOnboarding(blank, { skipped: [] }, old).isNew], [false, false], "an established business isn't nagged");
  assert.equal(buildOnboarding(blank, { skipped: [], visibility: "shown" }, old).visible, true, "but can bring it back");
  assert.deepEqual([buildOnboarding(blank, { skipped: [], visibility: "hidden" }, now).visible, buildOnboarding(blank, { skipped: [], visibility: "hidden" }, now).hidden], [false, true]);
  assert.equal(buildOnboarding({ ...blank, ...allDone, mobileSignIns: 1 }, { skipped: [], visibility: "shown" }, now).visible, true, "brought back, a finished list still shows");
});

test("onboarding: a lapsed trial can still hide or skip the checklist", () => {
  assert.equal(gate("POST", "/onboarding", { state: "lapsed", trialEndsAt: "2026-01-01T00:00:00.000Z", trialDaysLeft: 0 }), undefined);
});

test("onboarding: owners see it, follow their records, skip, hide and bring it back; workers can't", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("setup@test.local", "Setup Care") });
    assert.equal(owner.statusCode, 201);
    const boss = { cookie: cookieFrom(owner) };
    const organisationId = repository.memberships.at(-1)!.organisationId;

    let view = (await app.inject({ method: "GET", url: "/v1/onboarding", headers: boss })).json().data;
    assert.deepEqual([view.percent, view.visible], [0, true]);
    assert.equal(view.steps.find((step: { id: string }) => step.id === "participant").status, "todo");

    // Adding a participant ticks the step without anyone touching the checklist.
    const added = await app.inject({ method: "POST", url: "/v1/participants", headers: boss, payload: { firstName: "Marisa", lastName: "Lopez", status: "active" } });
    assert.equal(added.statusCode, 201, added.body);
    view = (await app.inject({ method: "GET", url: "/v1/onboarding", headers: boss })).json().data;
    assert.equal(view.steps.find((step: { id: string }) => step.id === "participant").status, "done");
    assert.deepEqual(view.steps.find((step: { id: string }) => step.id === "plan").link, { page: "participants", params: { id: added.json().data.id, tab: "plan" } });
    assert.equal(view.done, 1);

    const skipped = await app.inject({ method: "POST", url: "/v1/onboarding", headers: boss, payload: { action: "skip", step: "bot" } });
    assert.equal(skipped.statusCode, 200);
    assert.equal(skipped.json().data.steps.find((step: { id: string }) => step.id === "bot").status, "skipped");
    const required = await app.inject({ method: "POST", url: "/v1/onboarding", headers: boss, payload: { action: "skip", step: "shift" } });
    assert.deepEqual([required.statusCode, required.json().error.code], [400, "STEP_REQUIRED"]);
    assert.equal((await app.inject({ method: "POST", url: "/v1/onboarding", headers: boss, payload: { action: "skip", step: "nonsense" } })).statusCode, 400);
    const unskipped = await app.inject({ method: "POST", url: "/v1/onboarding", headers: boss, payload: { action: "unskip", step: "bot" } });
    assert.equal(unskipped.json().data.steps.find((step: { id: string }) => step.id === "bot").status, "todo");

    const hidden = await app.inject({ method: "POST", url: "/v1/onboarding", headers: boss, payload: { action: "hide" } });
    assert.deepEqual([hidden.json().data.visible, hidden.json().data.hidden], [false, true]);
    assert.equal((await app.inject({ method: "GET", url: "/v1/onboarding", headers: boss })).json().data.visible, false, "stays hidden");
    const shown = await app.inject({ method: "POST", url: "/v1/onboarding", headers: boss, payload: { action: "show" } });
    assert.deepEqual([shown.json().data.visible, shown.json().data.hidden], [true, false]);

    // A support worker in the same business gets neither the list nor the controls.
    const account = await app.providerAuth.api.signUpEmail({ body: { name: "Will Worker", email: "will@setup.test", password: "MemberSecure123!" } });
    repository.users.push({ id: account.user.id, email: "will@setup.test", firstName: "Will", lastName: "Worker", passwordHash: "managed-by-better-auth", isActive: true });
    repository.memberships.push({ organisationId, userId: account.user.id, role: "support_worker" });
    const login = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "will@setup.test", password: "MemberSecure123!" } });
    const worker = { cookie: cookieFrom(login) };
    assert.equal((await app.inject({ method: "GET", url: "/v1/onboarding", headers: worker })).statusCode, 403);
    assert.equal((await app.inject({ method: "POST", url: "/v1/onboarding", headers: worker, payload: { action: "hide" } })).statusCode, 403);
    // The owner's team step now counts Will.
    assert.equal((await app.inject({ method: "GET", url: "/v1/onboarding", headers: boss })).json().data.steps.find((step: { id: string }) => step.id === "team").status, "done");

    // Another business's checklist is its own.
    const other = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("other@test.local", "Other Care") });
    const otherView = (await app.inject({ method: "GET", url: "/v1/onboarding", headers: { cookie: cookieFrom(other) } })).json().data;
    assert.deepEqual([otherView.done, otherView.steps.find((step: { id: string }) => step.id === "bot").status], [0, "todo"]);
    assert.equal((await app.inject({ method: "GET", url: "/v1/onboarding" })).statusCode, 401);
  } finally {
    await app.close();
  }
});
