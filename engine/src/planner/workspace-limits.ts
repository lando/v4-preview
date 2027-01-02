import type { ProviderCapabilities, WorkspaceClaim } from "@lando/sdk/schema";
import { Predicate } from "effect";
import { findUnsupportedComposeKnob } from "../services/compose-knobs.ts";

/** Records on a workspace's plan which limits were asked for and whether its containers get them. */
export const WORKSPACE_LIMITS_PLAN_KEY = "@lando/core/workspace-limits";

type Limits = NonNullable<WorkspaceClaim["limits"]>;

const fields = (value: unknown): Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) ? { ...value } : {};

/**
 * The lower of an authored value and the limit. An authored 0 means no limit, and so does a CPU count that
 * the create request rounds to 0 nanoCPUs. Anything that is no number stays, so that lowering can refuse it
 * as it does outside a workspace.
 */
const lower = (authored: unknown, limit: number): unknown => {
  if (authored === undefined) return limit;
  if (Predicate.isString(authored) && authored.trim() === "") return authored;
  const value = Predicate.isString(authored) ? Number(authored) : authored;
  if (!Predicate.isNumber(value) || !Number.isFinite(value) || value < 0) return authored;
  return Math.round(value * 1e9) === 0 || value > limit ? limit : authored;
};

const limitService = (planned: unknown, { cpus, memoryBytes }: Limits): unknown => {
  const service = fields(planned);
  const extensions = fields(service.extensions);
  const compose = fields(extensions.compose);
  const deploy = fields(compose.deploy);
  const resources = fields(deploy.resources);
  const authored = fields(resources.limits);
  const reservations = fields(resources.reservations);
  const limits = {
    ...authored,
    ...(cpus === undefined ? {} : { cpus: lower(authored.cpus, cpus) }),
    ...(memoryBytes === undefined ? {} : { memory: lower(authored.memory, memoryBytes) }),
  };
  // Engines refuse a container that reserves more memory than it may use.
  const reserved =
    memoryBytes !== undefined &&
    Predicate.isNumber(reservations.memory) &&
    Predicate.isNumber(limits.memory) &&
    reservations.memory > limits.memory
      ? { reservations: { ...reservations, memory: limits.memory } }
      : {};
  return {
    ...service,
    extensions: {
      ...extensions,
      compose: { ...compose, deploy: { ...deploy, resources: { ...resources, limits, ...reserved } } },
    },
  };
};

/** The limits asked for, and whether the provider takes the `deploy.resources` that a Landofile can set. */
export const workspaceLimitsPlan = (limits: Limits | undefined, capabilities: ProviderCapabilities) =>
  limits === undefined
    ? undefined
    : {
        limits,
        applied:
          findUnsupportedComposeKnob([{ service: "workspace", key: "deploy.resources" }], capabilities) ===
          undefined,
      };

/** Limits every container of the app, when the provider can. */
export const limitServices = <A extends { readonly services: Record<string, unknown> }>(
  app: A,
  limits: Limits | undefined,
  capabilities: ProviderCapabilities,
) =>
  limits === undefined || workspaceLimitsPlan(limits, capabilities)?.applied !== true
    ? app
    : {
        ...app,
        services: Object.fromEntries(
          Object.entries(app.services).map(([name, service]) => [name, limitService(service, limits)]),
        ),
      };

/** What a plan says about its containers' limits, or undefined when no limit was asked for. */
export const plannedLimits = ({ extensions }: { readonly extensions: Readonly<Record<string, unknown>> }) => {
  const { applied } = fields(extensions[WORKSPACE_LIMITS_PLAN_KEY]);
  return Predicate.isBoolean(applied) ? { applied } : undefined;
};
