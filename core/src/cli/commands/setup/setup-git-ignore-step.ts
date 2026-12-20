import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import {
  type GitIgnoreWriteOutcome,
  gitIgnoreConfigSourceCause,
  gitIgnoreManualRemedy,
  gitIgnoreUnsafeRemedy,
  planGitGlobalIgnore,
} from "@lando/engine/services/git-global-ignore";
import { formatPermissionMode } from "@lando/paths/private-write";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import { Effect } from "effect";
import { resolveSecretsRedactor } from "../secrets-redactor";

const GIT_IGNORE_WARNING = "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN";

const gitIgnoreWarning = (input: {
  readonly reason: string;
  readonly path?: string;
  readonly mode?: number;
  readonly targetPath?: string;
  readonly missing?: string;
  readonly message: string;
  readonly remediation: string;
}): LandoCommandWarning => ({
  code: GIT_IGNORE_WARNING,
  message: input.message,
  remediation: input.remediation,
  context: {
    reason: input.reason,
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.mode === undefined ? {} : { mode: formatPermissionMode(input.mode) }),
    ...(input.targetPath === undefined ? {} : { targetPath: input.targetPath }),
    ...(input.missing === undefined ? {} : { missing: input.missing }),
  },
});

/** The warning for a write that did not fully succeed, with its path redacted before quoting. */
export const gitIgnoreWriteWarning = (
  outcome: Exclude<GitIgnoreWriteOutcome, { readonly status: "published" }>,
  redact: (value: string) => string,
): LandoCommandWarning => {
  const path = redact(outcome.path);
  if (outcome.status === "sync-failed")
    return gitIgnoreWarning({
      reason: "sync-failed",
      path,
      message: `Setup wrote the global Git ignore file at ${path}, but could not flush its directory; the file is already updated.`,
      remediation: gitIgnoreUnsafeRemedy({ reason: "sync-failed", path }),
    });
  const { reason } = outcome;
  const configSource = outcome.configSource === undefined ? undefined : redact(outcome.configSource);
  const cause = gitIgnoreConfigSourceCause({
    reason,
    path,
    ...(configSource === undefined ? {} : { configSource }),
  });
  const message =
    cause !== undefined
      ? `Lando won't edit your global Git ignore file because ${cause}; Lando left it unchanged.`
      : reason === "commit-refused"
        ? `The global Git ignore file at ${path} changed before Lando could write it; Lando left it unchanged.`
        : reason === "write-failed"
          ? `Setup could not write the global Git ignore file at ${path}; Lando left it unchanged.`
          : `The global Git ignore file at ${path} is no longer safe to write (${reason}); Lando left it unchanged.`;
  return gitIgnoreWarning({
    reason,
    path,
    ...(outcome.mode === undefined ? {} : { mode: outcome.mode }),
    message,
    remediation: gitIgnoreUnsafeRemedy({
      reason,
      path,
      ...(configSource === undefined ? {} : { configSource }),
      ...(outcome.kind === undefined ? {} : { kind: outcome.kind }),
      ...(outcome.pathSetting === undefined ? {} : { pathSetting: outcome.pathSetting }),
      ...(outcome.workTreeKind === undefined ? {} : { workTreeKind: outcome.workTreeKind }),
      ...(outcome.workTreeRelocatable === undefined
        ? {}
        : { workTreeRelocatable: outcome.workTreeRelocatable }),
    }),
  });
};

/** Installs the global ignore block and warns without failing setup when it cannot. */
export const runGitIgnoreSetupStep = Effect.fn("SetupCommand.runGitIgnoreStep")(function* (
  env: Readonly<Record<string, string | undefined>>,
  userDataRoot: string,
) {
  const { redact } = yield* resolveSecretsRedactor({ sourceEnv: env });
  const plan = yield* planGitGlobalIgnore({ env, userDataRoot });
  switch (plan.status) {
    case "unavailable":
      return;
    case "unsafe": {
      if (plan.reason === "disabled") return;
      const path = plan.path === undefined ? undefined : redact(plan.path);
      const configSource = plan.configSource === undefined ? undefined : redact(plan.configSource);
      const cause = gitIgnoreConfigSourceCause({
        reason: plan.reason,
        ...(path === undefined ? {} : { path }),
        ...(configSource === undefined ? {} : { configSource }),
      });
      if (plan.missing !== undefined) {
        if (plan.missing.length === 0) return;
        const targetPath = redact(plan.targetPath ?? plan.path ?? "");
        const missing = plan.missing.join(", ");
        yield* publishCommandWarnings([
          gitIgnoreWarning({
            reason: plan.reason,
            ...(path === undefined ? {} : { path }),
            ...(plan.mode === undefined ? {} : { mode: plan.mode }),
            targetPath,
            missing,
            message:
              cause === undefined
                ? `Setup found missing global Git ignore rules in ${targetPath} (${plan.reason}): ${missing}.`
                : `Lando won't edit your global Git ignore file because ${cause}; add the missing rules to ${targetPath}: ${missing}.`,
            remediation: gitIgnoreManualRemedy({
              reason: plan.reason,
              ...(path === undefined ? {} : { path }),
              targetPath,
              missing: plan.missing,
              ...(configSource === undefined ? {} : { configSource }),
              ...(plan.kind === undefined ? {} : { kind: plan.kind }),
              ...(plan.pathSetting === undefined ? {} : { pathSetting: plan.pathSetting }),
              ...(plan.workTreeKind === undefined ? {} : { workTreeKind: plan.workTreeKind }),
              ...(plan.workTreeRelocatable === undefined
                ? {}
                : { workTreeRelocatable: plan.workTreeRelocatable }),
            }),
          }),
        ]);
        return;
      }
      yield* publishCommandWarnings([
        gitIgnoreWarning({
          reason: plan.reason,
          ...(path === undefined ? {} : { path }),
          ...(plan.mode === undefined ? {} : { mode: plan.mode }),
          message:
            cause === undefined
              ? `Setup could not update the global Git ignore file${path === undefined ? "" : ` at ${path}`}: ${plan.reason}.`
              : `Lando won't edit your global Git ignore file because ${cause}.`,
          remediation: gitIgnoreUnsafeRemedy({
            reason: plan.reason,
            ...(path === undefined ? {} : { path }),
            ...(configSource === undefined ? {} : { configSource }),
            ...(plan.kind === undefined ? {} : { kind: plan.kind }),
            ...(plan.pathSetting === undefined ? {} : { pathSetting: plan.pathSetting }),
            ...(plan.workTreeKind === undefined ? {} : { workTreeKind: plan.workTreeKind }),
            ...(plan.workTreeRelocatable === undefined
              ? {}
              : { workTreeRelocatable: plan.workTreeRelocatable }),
          }),
        }),
      ]);
      return;
    }
    case "inspected": {
      if (!plan.install) return;
      const outcome = yield* plan.install;
      if (outcome.status === "published") return;
      yield* publishCommandWarnings([gitIgnoreWriteWarning(outcome, redact)]);
      return;
    }
    default:
      return plan satisfies never;
  }
});
