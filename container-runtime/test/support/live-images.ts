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

type AcquirePlanImagesOptions<E = never> = Partial<Omit<PullImageOptions<E>, "policy">>;

export const acquirePlanImages = <E = never>(
  plan: Pick<AppPlan, "services">,
  api: EngineHttpApi,
  options: AcquirePlanImagesOptions<E> = {},
): Effect.Effect<void, ProviderUnavailableError | ProviderConfigError | ProviderInternalError | E> => {
  const { ctx = defaultContext(), dialect = libpodPullDialect, ...pullOptions } = options;
  const refs = new Set(
    Object.values(plan.services).flatMap((service) =>
      service.artifact?.kind === "ref" && !isProducedArtifact(service) ? [service.artifact.ref] : [],
    ),
  );
  return Effect.forEach(
    [...refs],
    (ref) => pullImage(api, ref, { ...pullOptions, ctx, dialect, policy: "missing" }),
    { discard: true },
  );
};
