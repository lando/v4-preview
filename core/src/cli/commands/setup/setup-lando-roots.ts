/**
 * Root-owned files under Lando's roots (usually from running lando with sudo) break later writes
 * with generic IO errors. Setup decides at planning, before any question, sudo prompt, or change,
 * what to do about them: when Lando can give every one back, it plans that as the run's first host
 * change; when any is one Lando will not touch (a hard link, an entry under a root its walker
 * refuses, or any entry outside Linux and WSL), setup fails at once with just those and the
 * command for each. After the repair, anything still root-owned, including what the walker left
 * on purpose or could not finish, fails setup before a later stage writes there.
 */
import { userInfo } from "node:os";

import { homeOfUid } from "@lando/engine/host/account-home";
import type { RootOwnedEntry } from "@lando/engine/host/root-ownership";
import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import { writeAccessVerdict } from "@lando/paths/private-write";
import { causeMessage } from "@lando/sdk/errors";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import { type HostChangeApplier, PathsService } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { CliInvocation } from "../../../runtime/invocation-context";
import {
  REPAIR_ROOT_OWNERSHIP,
  type RootOwnershipRepairPlan,
  planRootOwnershipRepair,
  remainingRootOwnedMessage,
  rootOwnedManualCommands,
} from "../../host-changes/root-ownership-change";
import {
  REPAIR_ROOT_PRIVACY,
  type RootPrivacyRepairPlan,
  planRootPrivacyRepair,
  rootPrivacyManualCommands,
} from "../../host-changes/root-privacy-change";
import { landoInvocationPrefix } from "../../lando-invocation-prefix";
import { resolveSecretsRedactor } from "../secrets-redactor";
import type { SetupReadinessRecorder } from "./setup-steps";
import { RootOwnedLandoFilesError } from "./setup-steps";

const rootOwnedError = (entries: ReadonlyArray<RootOwnedEntry>, preface = "") =>
  new RootOwnedLandoFilesError({
    message: `${preface}${remainingRootOwnedMessage(entries.length)}`,
    paths: entries.map((entry) => entry.path),
    remediation: `Fix each one yourself, then rerun \`lando setup\` without sudo (Lando asks for administrator access itself when a step needs it):\n${rootOwnedManualCommands(entries)}`,
  });

/** The repair to plan, or nothing when every Lando file is the user's. */
export const planLandoRootsRepair = Effect.fnUntraced(function* () {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) return undefined;
  // An account without a passwd entry still has its files repaired by uid. Its home comes from the
  // same lookup the walker makes as root, so the two never disagree; without one, nothing is planned.
  const account = Result.try(() => userInfo());
  const plan = yield* planRootOwnershipRepair({
    paths: yield* PathsService,
    uid,
    gid,
    user: Result.isSuccess(account) ? account.success.username : String(uid),
    platform: process.platform,
    home: homeOfUid(uid),
    invocation: landoInvocationPrefix(process.execPath, process.argv),
    writeAccessVerdict,
  });
  if (plan.manual.length > 0) return yield* Effect.fail(rootOwnedError(plan.manual));
  return plan.proposal === undefined ? undefined : plan;
});

export const planLandoRootsPrivacy = Effect.fnUntraced(function* (rootOwnership?: RootOwnershipRepairPlan) {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined) return undefined;
  const plan = yield* planRootPrivacyRepair({
    paths: yield* PathsService,
    uid,
    env: (yield* CliInvocation).env,
    invocation: landoInvocationPrefix(process.execPath, process.argv),
    ...(rootOwnership === undefined
      ? {}
      : {
          rootOwnershipRepair: {
            paths: rootOwnership.repairable.map(({ path }) => path),
            ...(gid === undefined ? {} : { gid }),
          },
        }),
  });
  return plan.proposal === undefined ? undefined : plan;
});

/**
 * Apply the approved permission repair, then evaluate again: anything still eligible is reported
 * as a warning and never fails setup. The root-ownership repair runs first; a mode tightened here
 * applies only after it. An approved repair that failed or left targets warns with the error and
 * manual commands; one that was declined or not approved keeps the skipped-change warning.
 */
export const applyLandoRootsPrivacy = Effect.fnUntraced(function* (
  hostChanges: HostChangeApplier,
  plan: RootPrivacyRepairPlan,
  recorder?: SetupReadinessRecorder,
) {
  const approved = hostChanges.approved(REPAIR_ROOT_PRIVACY) !== undefined;
  let applyFailure: unknown;
  if (approved) {
    const applied = yield* Effect.result(hostChanges.apply(REPAIR_ROOT_PRIVACY));
    if (Result.isFailure(applied)) applyFailure = applied.failure;
  }
  const left = yield* plan.remaining;
  if (left.length === 0 && applyFailure === undefined) {
    if (recorder !== undefined)
      yield* recorder.record({
        id: "lando-roots",
        status: "satisfied",
        evidence: "Lando's own directory permissions are private.",
      });
    return;
  }

  const { redact } = yield* resolveSecretsRedactor({ sourceEnv: (yield* CliInvocation).env });
  const paths = left.map(({ path }) => redact(path));
  const manual = redact(rootPrivacyManualCommands(left));
  if (!approved) {
    const summary = `Lando left ${left.length} Lando director${left.length === 1 ? "y" : "ies"} writable by other users or not owner-only: ${paths.join(", ")}.`;
    const remediation = `Run \`lando setup\` in a terminal and approve the permission repair, or run: ${manual}`;
    if (recorder !== undefined)
      yield* recorder.record({
        id: "lando-roots",
        status: "skipped",
        evidence: summary,
        remediation,
      });
    yield* publishCommandWarnings([
      {
        code: "LANDO_HOST_CHANGE_SKIPPED",
        message: summary,
        remediation,
        context: { change: String(REPAIR_ROOT_PRIVACY) },
      } satisfies LandoCommandWarning,
    ]);
    return;
  }

  const errorText =
    applyFailure === undefined
      ? "Lando's permission repair left eligible directories after it finished."
      : redact(causeMessage(applyFailure));
  const remaining =
    left.length === 0
      ? ""
      : ` Lando left ${left.length} Lando director${left.length === 1 ? "y" : "ies"} writable by other users or not owner-only: ${paths.join(", ")}.`;
  const errorSentence = errorText.endsWith(".") ? errorText : `${errorText}.`;
  const summary = `Lando could not tighten its directory permissions: ${errorSentence}${remaining}`;
  const remediation =
    left.length === 0
      ? "Rerun `lando setup` to retry the permission repair."
      : `Run these commands yourself, then rerun \`lando setup\` if setup still reports a problem:\n${manual}`;
  if (recorder !== undefined)
    yield* recorder.record({
      id: "lando-roots",
      status: "skipped",
      evidence: summary,
      remediation,
    });
  yield* publishCommandWarnings([
    {
      code: "LANDO_HOST_CHANGE_FAILED",
      message: summary,
      remediation,
      context: { change: String(REPAIR_ROOT_PRIVACY), reason: errorText },
    } satisfies LandoCommandWarning,
  ]);
});

/** Give the files back before anything writes under the roots, then check that none remain. */
export const applyLandoRootsRepair = Effect.fnUntraced(function* (
  hostChanges: HostChangeApplier,
  plan: RootOwnershipRepairPlan,
) {
  if (hostChanges.approved(REPAIR_ROOT_OWNERSHIP) === undefined) return;
  const outcome = yield* hostChanges.apply(REPAIR_ROOT_OWNERSHIP);
  const { rootOwned } = yield* plan.remaining;
  if (rootOwned.length > 0) {
    return yield* Effect.fail(
      rootOwnedError(
        rootOwned,
        outcome.outcome === "applied" ? "Lando gave back what it safely could. " : "",
      ),
    );
  }
});
