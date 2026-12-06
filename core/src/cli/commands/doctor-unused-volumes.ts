import { listAppStorage } from "@lando/engine/operations/storage-list";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import type { StorageListResult } from "@lando/sdk/schema";
import { LandofileService } from "@lando/sdk/services";
import { Effect, Option, Result } from "effect";
import { passCheckNamed, warnCheck } from "./doctor-check-builders";
import type { DoctorSectionResult } from "./doctor-contract";
import { isolateDoctorSection } from "./doctor-self";

const skippedSection = (reason: string): DoctorSectionResult => ({ checks: [], skipped: [{ reason }] });

const sectionFor = (
  listed: Result.Result<StorageListResult, { readonly message: string; readonly remediation?: string }>,
  redact: (value: string) => string,
): DoctorSectionResult => {
  if (Result.isFailure(listed)) {
    const { message, remediation } = listed.failure;
    return skippedSection(
      `Lando could not read this app's storage: ${redact(message)}${remediation ? ` ${redact(remediation)}` : ""}`,
    );
  }
  const { app, unused } = listed.success;
  if (!unused.observed)
    return skippedSection(
      redact(`No complete volume inventory was read, so unused volumes are unknown: ${unused.reason}`),
    );
  const context = { app: redact(app) };
  if (unused.volumes.length === 0)
    return { checks: [passCheckNamed({ name: "unused-volumes", subject: context.app, context })] };
  return {
    checks: [
      warnCheck({
        name: "unused-volumes",
        subject: context.app,
        recovery: "manual",
        context: { ...context, volumes: unused.volumes.map(({ store }) => redact(store)) },
        solutions: [
          {
            kind: "manual",
            description:
              "No service in the Landofile mounts these volumes. Review them with `lando storage:list`, then delete them with `lando storage:prune`. Prune asks before deleting anything, also removes leftover containers of services the Landofile no longer defines, and keeps any volume another container still holds.",
            command: "lando storage:prune",
          },
        ],
      }),
    ],
  };
};

const collect = Effect.fnUntraced(function* (redact: (value: string) => string) {
  const landofiles = yield* Effect.serviceOption(LandofileService);
  if (Option.isNone(landofiles))
    return skippedSection("The Landofile service is unavailable, so unused volumes were not checked.");
  const listed = yield* listAppStorage().pipe(
    // Doctor's runtime stops at the provider level, which has no planner.
    Effect.provide(AppPlannerLayer.layer),
    Effect.provideService(LandofileService, landofiles.value),
    Effect.result,
  );
  return sectionFor(listed, redact);
});

export const unusedVolumesDoctorChecks = Effect.fnUntraced(function* (input: {
  readonly budgetMs: number;
  readonly redact: (value: string) => string;
}) {
  const outcome = yield* isolateDoctorSection({
    section: "unused-volumes",
    effect: collect(input.redact),
    fallback: skippedSection("Unused volumes could not be checked; no volume verdict was made."),
    budgetMs: input.budgetMs,
    redact: input.redact,
  });
  return outcome.self === undefined
    ? outcome.value
    : skippedSection(`${outcome.self.context.reason}: ${outcome.self.context.message}`);
});
