import type { AppPlanBase, LandoCommandWarning, ServiceContainerChange } from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  type EnvironmentValueResolverSession,
  EventService,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { Effect, Redacted, Result } from "effect";
import { admissionAwareResult } from "../lifecycle/failure-compensation.ts";
import { recheckProjectExposure } from "../project-approval/exposure.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";

type StaleSecretFileWarning = Extract<LandoCommandWarning, { code: "LANDO_SECRET_FILE_STALE" }>;

const staleWarning = (service: string, names: ReadonlyArray<string>): StaleSecretFileWarning => ({
  code: "LANDO_SECRET_FILE_STALE",
  message: `${
    names.length === 1
      ? `The file for secret ${names[0]} differs`
      : `The files for secrets ${names.join(", ")} differ`
  } from what ${service} started with.`,
  remediation: `Run \`lando restart -s ${service}\` to give it the current ${names.length === 1 ? "file" : "files"}.`,
  context: { service, files: names.join(",") },
});

/**
 * Warns about each service that apply kept running while a host file behind one of its secrets
 * changed. It reads host files only, never a secret store, and a failed read says nothing.
 */
export const warnStaleSecretFiles = Effect.fnUntraced(function* (input: {
  readonly provider: Pick<RuntimeProviderShape, "readContainerSecrets">;
  readonly plan: AppPlanBase;
  readonly changes: Readonly<Record<string, ServiceContainerChange>> | undefined;
  readonly environment: EnvironmentValueResolverSession | undefined;
}) {
  const { provider, plan, changes = {} } = input;
  const kept = Object.values(plan.services).flatMap((service) => {
    const secretFiles = (service.secretFiles ?? []).filter(({ source }) => source.kind === "file");
    return changes[service.name]?.action === "kept" && secretFiles.length > 0
      ? [{ ...service, secretFiles }]
      : [];
  });
  if (kept.length === 0) return;
  const warnings = yield* Effect.gen(function* () {
    yield* recheckProjectExposure(plan);
    const session = input.environment ?? (yield* (yield* EnvironmentValueResolver).openSession());
    const held = yield* provider.readContainerSecrets(
      { app: plan.id, plan },
      { services: kept.map(({ name }) => name), bestEffort: true },
    );
    return yield* Effect.forEach(kept, (service) =>
      session.resolveSecretFiles(plan, service).pipe(
        Effect.map((current) => {
          const files = held.flatMap((container) =>
            container.service === service.name ? container.files : [],
          );
          const stale = service.secretFiles.filter(({ target }) => {
            const started = files.find((file) => file.target === target);
            const now = current.find((file) => file.target === target);
            return (
              started !== undefined &&
              now !== undefined &&
              !Buffer.from(Redacted.value(started.content)).equals(Redacted.value(now.content))
            );
          });
          return stale.length === 0
            ? []
            : [staleWarning(service.name, [...new Set(stale.map(({ name }) => name))])];
        }),
        admissionAwareResult,
        Effect.map((result) => Result.getOrElse(result, () => [])),
      ),
    );
  }).pipe(
    Effect.scoped,
    admissionAwareResult,
    Effect.map((result) => Result.getOrElse(result, () => [])),
  );
  const events = yield* EventService;
  yield* publishCommandWarnings(warnings.flat(), { events });
});
