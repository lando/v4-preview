/**
 * Doctor integration for the two directory-permission checks: decide whether a refusal names a
 * repairable target, word the finding's remedy, and under `--fix` ask in a terminal, apply the
 * non-privileged change through a `HostChangeApplier` with an explicit `ProcessRunner`, re-check,
 * and report `fixOutcome: recovered | failed | skipped-manual`.
 */
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import type { HostChangeProposal, LandoPaths } from "@lando/sdk/services";
import { InteractionService, PrivilegeService, ProcessRunner } from "@lando/sdk/services";
import { Effect, Option, Result } from "effect";
import type { DoctorFinding } from "../commands/doctor-contract";
import { type DoctorDeferredFix, deferDoctorHostFix } from "../commands/doctor-host-fix";
import { approveHostChanges, askingInteraction } from "./approve";
import {
  REPAIR_ROOT_PRIVACY,
  type RootPrivacyRepairPlan,
  planRootPrivacyRepair,
} from "./root-privacy-change";

export const ROOT_PRIVACY_ASKS =
  "Run `lando doctor --fix` or `lando setup` (Lando asks before changing these permissions)";
const SKIPPED_PREFIX =
  "This run cannot ask for your approval, so doctor changed nothing. Run `lando setup --yes` to let Lando tighten these permissions, or run the manual command yourself";

export type RootPrivacyFixOutcome =
  | { readonly outcome: "recovered" }
  | { readonly outcome: "failed"; readonly error?: string | undefined }
  | { readonly outcome: "skipped-manual" };

export const planDoctorRootPrivacyTarget = Effect.fnUntraced(function* (input: {
  readonly paths: Pick<LandoPaths, "roots" | "platform">;
  readonly targetPath: string;
  readonly uid: number | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly invocation: ReadonlyArray<string>;
  readonly host?: PrivateGroupHost | undefined;
}): Effect.fn.Return<RootPrivacyRepairPlan | undefined> {
  if (input.uid === undefined || input.paths.platform === "win32") return undefined;
  const plan = yield* planRootPrivacyRepair({
    paths: input.paths,
    uid: input.uid,
    env: input.env,
    invocation: input.invocation,
    targetPaths: [input.targetPath],
    ...(input.host === undefined ? {} : { host: input.host }),
  });
  return plan.proposal === undefined ? undefined : plan;
});

/** Prefix a manual permission remedy with the doctor/setup offer when Lando may make the change. */
export const rootPrivacySolutionDescription = (manual: string, offered: boolean): string =>
  offered ? `${ROOT_PRIVACY_ASKS}. ${manual}` : manual;

const withFixOutcome = (description: string, outcome: RootPrivacyFixOutcome): string => {
  switch (outcome.outcome) {
    case "skipped-manual":
      return description.includes(`${ROOT_PRIVACY_ASKS}. `)
        ? description.replace(`${ROOT_PRIVACY_ASKS}. `, `${SKIPPED_PREFIX}. `)
        : `${SKIPPED_PREFIX}. ${description}`;
    case "failed":
    case "recovered":
      return description;
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
};

const attachOutcome = (
  findings: ReadonlyArray<DoctorFinding>,
  outcome: RootPrivacyFixOutcome,
): ReadonlyArray<DoctorFinding> =>
  findings.map((finding) => ({
    ...finding,
    context: {
      ...finding.context,
      fixOutcome: outcome.outcome,
      ...(outcome.outcome === "failed" && outcome.error !== undefined ? { fixError: outcome.error } : {}),
    },
    solutions: finding.solutions.map((solution) => ({
      ...solution,
      description: withFixOutcome(solution.description, outcome),
    })),
  }));

const withExplicitRunner = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.serviceOption(ProcessRunner).pipe(
    Effect.flatMap((provided) =>
      provided._tag === "Some"
        ? effect.pipe(Effect.provideService(ProcessRunner, provided.value))
        : effect.pipe(Effect.provide(BunProcessRunner.layer)),
    ),
  ) as Effect.Effect<A, E, R>;

/** Ask, apply the change with a runner, re-check, and attach the resulting fix outcome. */
export const deferRootPrivacyDoctorFix = Effect.fnUntraced(function* (input: {
  readonly check: string;
  readonly proposal: HostChangeProposal;
  readonly redact: (text: string) => string;
  readonly recheck: Effect.Effect<ReadonlyArray<DoctorFinding>>;
}): Effect.fn.Return<DoctorDeferredFix> {
  const fix = Effect.fnUntraced(function* () {
    const interaction = yield* askingInteraction(
      Option.getOrUndefined(yield* Effect.serviceOption(InteractionService)),
      false,
    );
    if (interaction === undefined) {
      const findings = yield* input.recheck;
      return attachOutcome(findings, { outcome: "skipped-manual" });
    }
    const applied = yield* Effect.scoped(
      Effect.gen(function* () {
        // Doctor has no `--yes`: the repair runs only after a terminal answer.
        const run = yield* approveHostChanges({
          command: "doctor",
          proposals: [input.proposal],
          yes: false,
          optInFlags: new Set(),
          interaction,
          privilege: Option.getOrUndefined(yield* Effect.serviceOption(PrivilegeService)),
        });
        return yield* run.applier.apply(REPAIR_ROOT_PRIVACY);
      }),
    ).pipe(withExplicitRunner, Effect.result);
    const findings = yield* input.recheck;
    if (Result.isFailure(applied)) {
      return attachOutcome(findings, {
        outcome: "failed",
        error: input.redact(applied.failure.message),
      });
    }
    const outcome = applied.success.outcome;
    const passed = findings.every((finding) => finding.name !== input.check || finding.status === "pass");
    return attachOutcome(
      findings,
      passed && (outcome === "applied" || outcome === "already-satisfied")
        ? { outcome: "recovered" }
        : { outcome: "failed" },
    );
  });
  return yield* deferDoctorHostFix(input.check, fix());
});
