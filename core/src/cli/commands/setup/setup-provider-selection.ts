/**
 * `meta:setup` provider selection and the synthetic setup plan.
 *
 * A system runtime (`docker`/`podman`) requires an existing host install, so
 * `systemRuntimeUnavailableError` is the remediation-bearing failure when it is
 * absent. Remediation tells the user to install that runtime and rerun with the
 * same `--provider`, or to use `--provider=lando`; it never claims that plain
 * `lando setup` will install Docker or Podman. `maybeSelectSetupProvider` only
 * prompts when the provider was the capability default and the run is
 * interactive; otherwise it honors the resolved selection. `setupProviderPlan`
 * is the minimal plan used to drive provider selection from the registry.
 */

import type { ProviderSelectionResolution } from "@lando/engine/providers/precedence";
import type { InteractionUnavailableError } from "@lando/sdk/errors";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlanBase, ProviderId } from "@lando/sdk/schema";
import type { InteractionError, InteractionServiceShape } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";

export const SYSTEM_RUNTIME_PROVIDERS: Record<string, string> = {
  docker: "Docker",
  podman: "Podman",
};

export const systemRuntimeUnavailableError = (providerId: string): ProviderUnavailableError => {
  const runtimeName = SYSTEM_RUNTIME_PROVIDERS[providerId] ?? providerId;
  return new ProviderUnavailableError({
    providerId,
    operation: "setup",
    message: `\`lando setup --provider=${providerId}\` requires an existing ${runtimeName} installation, but ${runtimeName} was not detected on this host.`,
    remediation: `Install ${runtimeName} and make sure it is running, then rerun \`lando setup --provider=${providerId}\`. To use the bundled Lando-managed runtime instead, run \`lando setup --provider=lando\`.`,
  });
};

export const setupProviderPlan = (provider: ProviderId): AppPlanBase => ({
  id: AppId.make("setup"),
  name: "setup",
  slug: "setup",
  root: AbsolutePath.make("/"),
  provider,
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  metadata: {
    resolvedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
    source: "meta:setup",
    runtime: 4,
  },
  extensions: {},
});

const SETUP_PROVIDER_CHOICES: ReadonlyArray<{ value: string; label: string }> = [
  { value: "lando", label: "Lando-managed runtime (bundled, recommended)" },
  { value: "docker", label: "Docker (existing installation required)" },
  { value: "podman", label: "Podman (existing installation required)" },
];

export const maybeSelectSetupProvider = (params: {
  readonly resolution: ProviderSelectionResolution;
  readonly yes: boolean;
  readonly nonInteractive: boolean;
  readonly skipProvider: boolean;
  readonly interaction?: InteractionServiceShape;
}): Effect.Effect<
  { readonly providerId: ProviderId; readonly source: ProviderSelectionResolution["source"] | "prompt" },
  Exclude<InteractionError, InteractionUnavailableError>
> => {
  const fallback = { providerId: params.resolution.providerId, source: params.resolution.source };
  if (params.resolution.source !== "default") return Effect.succeed(fallback);
  if (params.yes || params.nonInteractive || params.skipProvider || params.interaction === undefined) {
    return Effect.succeed(fallback);
  }
  return Effect.scoped(
    params.interaction.select({
      message: "Select the container runtime provider for Lando",
      name: "provider",
      default: String(fallback.providerId),
      choices: SETUP_PROVIDER_CHOICES,
      yes: params.yes,
    }),
  ).pipe(
    Effect.map((chosen) =>
      chosen === "" ? fallback : { providerId: ProviderId.make(chosen), source: "prompt" as const },
    ),
    Effect.catchTag("InteractionUnavailableError", () => Effect.succeed(fallback)),
  );
};
