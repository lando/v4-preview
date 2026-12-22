import type { ProviderConfigError, ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { AppPlan } from "@lando/sdk/schema";
import { Effect } from "effect";
import { libpodPullDialect } from "../../src/dialect.ts";
import type { EngineHttpApi, ProviderErrorContext } from "../../src/engine-api.ts";
import { isProducedArtifact } from "../../src/image-ensure.ts";
import { type PullImageOptions, pullImage } from "../../src/image-pull.ts";
import { standaloneSecretsRedactor } from "../../src/redact.ts";
import { runtimeRemediation } from "../../src/transport.ts";

const defaultContext = (): ProviderErrorContext => {
  const env = { ...process.env };
  return {
    providerId: "lando",
    remediation: `${runtimeRemediation} Run \`lando setup\` if the runtime is not installed or healthy.`,
    env,
    redactor: standaloneSecretsRedactor(env),
  };
};

const planImageRefs = (plan: Pick<AppPlan, "services">): ReadonlyArray<string> => [
  ...new Set(
    Object.values(plan.services).flatMap((service) =>
      service.artifact?.kind === "ref" && !isProducedArtifact(service) ? [service.artifact.ref] : [],
    ),
  ),
];

type AcquirePlanImagesOptions<E = never> = Partial<Omit<PullImageOptions<E>, "policy">>;

/** Pulls each distinct registry image a plan needs with policy `missing`; built artifacts are skipped. */
export const acquirePlanImages = <E = never>(
  plan: Pick<AppPlan, "services">,
  api: EngineHttpApi,
  options: AcquirePlanImagesOptions<E> = {},
): Effect.Effect<void, ProviderUnavailableError | ProviderConfigError | ProviderInternalError | E> => {
  const { ctx = defaultContext(), dialect = libpodPullDialect, ...pullOptions } = options;
  return Effect.forEach(
    planImageRefs(plan),
    (ref) => pullImage(api, ref, { ...pullOptions, ctx, dialect, policy: "missing" }),
    { discard: true },
  );
};
