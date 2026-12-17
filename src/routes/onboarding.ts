/**
 * The "Get set up" checklist for new businesses (owners and administrators):
 *   GET  /onboarding    each step's status worked out from the business's records, and the percent done
 *   POST /onboarding    { action: "skip" | "unskip", step }  say an optional step isn't needed (or take that back)
 *                       { action: "hide" | "show" }          take the card off your dashboard, or bring it back
 * Both answer with the checklist as it now stands.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import { billingFor } from "../billing/shared.js";
import { buildOnboarding, onboardingStepIds, optionalSteps, type OnboardingFacts } from "../onboarding/rules.js";
import { onboardingStoreFor } from "../onboarding/store.js";

const body = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["skip", "unskip"]), step: z.enum(onboardingStepIds) }).strict(),
  z.object({ action: z.enum(["hide", "show"]) }).strict(),
]);

export const onboardingRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);
  const store = onboardingStoreFor(app);
  const admin = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!can(request.principal!, "organisation", "admin")) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Only owners and administrators set up the business" } });
  };

  const current = async (request: FastifyRequest) => {
    const organisationId = request.principal!.organisation.id;
    const userId = request.principal!.id;
    const [facts, choices, billing] = await Promise.all([
      store.facts(organisationId, userId),
      store.choices(organisationId, userId),
      billingFor(app)?.current(organisationId).catch(() => undefined),
    ]);
    const withPlan: OnboardingFacts = billing ? { ...facts, subscription: { chosen: billing.standing.state === "active" || billing.standing.state === "past_due", trialDaysLeft: billing.standing.trialDaysLeft } } : facts;
    return buildOnboarding(withPlan, choices);
  };

  app.get("/onboarding", { preHandler: admin }, async (request) => ({ data: await current(request) }));

  app.post("/onboarding", { preHandler: admin, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = body.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose a step and what to do with it", fields: parsed.error.flatten().fieldErrors } });
    const organisationId = request.principal!.organisation.id;
    const input = parsed.data;
    if (input.action === "skip" || input.action === "unskip") {
      if (!optionalSteps.includes(input.step)) return reply.code(400).send({ error: { code: "STEP_REQUIRED", message: "This step can't be skipped. It goes away once it is done." } });
      await store.setSkipped(organisationId, input.step, input.action === "skip");
    } else {
      await store.setVisibility(organisationId, request.principal!.id, input.action === "hide" ? "hidden" : "shown");
    }
    await app.repository.appendAudit({ organisationId, actorUserId: request.principal!.id, action: `onboarding.${input.action}`, entityType: "organisation", entityId: organisationId, requestId: request.id, ipAddress: request.ip, metadata: "step" in input ? { step: input.step } : {} });
    return { data: await current(request) };
  });
};
