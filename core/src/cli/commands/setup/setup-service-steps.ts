/**
 * `meta:setup` optional-service setup steps (router, shell integration, shell profile PATH).
 *
 * Each step resolves its service optionally, runs its `setup`, and records the
 * readiness outcome (satisfied / skipped / unavailable / failed) — honoring the
 * matching `--skip-*` flag. They are pulled out of the command orchestration so
 * each service concern reads as one unit.
 */

import { resolve } from "node:path";
import { resolveProxyDefaultDomain } from "@lando/engine/config/proxy-default-domain";
import { resolveRouterConfigForApp } from "@lando/engine/config/router-config";
import {
  installShellProfileBlock,
  landoShellenvBlock,
  literalKshEnvPath,
  shellProfilePath,
} from "@lando/engine/host/shell-profile";
import { recordInstallShellProfile } from "@lando/engine/install/record";
import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import {
  SSH_SIDECAR_READINESS_POLICY,
  awaitRuntimeSshAgent,
} from "@lando/engine/subsystems/ssh-agent/session";
import { makeLandoPaths } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { SshAgentUnavailableError } from "@lando/sdk/errors";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import { type HostChangeApplier, RouterService, SshService } from "@lando/sdk/services";
import { Duration, Effect, Result } from "effect";
import { CliInvocation } from "../../../runtime/invocation-context";
import { resolveSecretsRedactor } from "../../commands/secrets-redactor";
import {
  ShellenvInstallRecordError,
  renderShellenv,
  shellProfileShellenvShell,
} from "../../commands/shellenv";
import { inputBooleanFlag } from "./setup-inputs";
import { SYSTEM_RUNTIME_PROVIDERS } from "./setup-provider-selection";
import { type SetupReadinessRecorder, ShellProfileIntegrationError } from "./setup-steps";

export const recordAbsentHostIntegration = (
  recorder: SetupReadinessRecorder,
  selectedProviderId: string,
  id: string,
  serviceName: string,
): Effect.Effect<void, never> => {
  if (selectedProviderId in SYSTEM_RUNTIME_PROVIDERS) {
    return recorder.record({
      id,
      status: "skipped",
      evidence: `${serviceName} skipped because the host-integration service is not provided on this layer.`,
    });
  }
  return recorder.recordUnavailable(id, serviceName);
};

export const runProxySetupStep = Effect.fn("SetupCommand.runProxySetupStep")(function* (
  input: unknown,
  recorder: SetupReadinessRecorder,
  hostChanges: HostChangeApplier,
  selectedProviderId = "lando",
) {
  if (inputBooleanFlag(input, "skip-proxy")) {
    yield* recorder.record({
      id: "proxy",
      status: "skipped",
      evidence: "Router setup skipped by --skip-proxy.",
    });
    return;
  }
  const proxy = yield* Effect.serviceOption(RouterService);
  if (proxy._tag === "Some") {
    const defaultDomain = yield* resolveProxyDefaultDomain;
    const config = yield* resolveRouterConfigForApp();
    yield* Effect.scoped(
      proxy.value.setup(
        { defaultDomain, ...config },
        { intent: "configure", hostChanges, reacquirePorts: true },
      ),
    ).pipe(Effect.tapError((cause) => recorder.recordFailure("proxy", cause)));
    yield* recorder.record({ id: "proxy", status: "satisfied", evidence: "Router setup completed." });
  } else {
    yield* recordAbsentHostIntegration(recorder, selectedProviderId, "proxy", "Proxy");
  }
});

export const runShellServiceSetupStep = Effect.fn("SetupCommand.runShellServiceSetupStep")(function* (
  input: unknown,
  recorder: SetupReadinessRecorder,
  selectedProviderId = "lando",
) {
  if (inputBooleanFlag(input, "skip-shell-integration")) {
    yield* recorder.record({
      id: "shell",
      status: "skipped",
      evidence: "Shell integration skipped by --skip-shell-integration.",
    });
    return;
  }
  const ssh = yield* Effect.serviceOption(SshService);
  if (ssh._tag === "Some") {
    const setup = yield* Effect.result(
      Effect.gen(function* () {
        yield* ssh.value.setup({ force: false });
        if (ssh.value.id !== "sidecar") return;
        const { state, detail } = yield* awaitRuntimeSshAgent();
        if (state !== "ready") {
          return yield* Effect.fail(
            new SshAgentUnavailableError({
              mode: "sidecar",
              reason: "sidecar-not-running",
              ...(detail === undefined ? {} : { detail }),
              message:
                (state === "stopped"
                  ? "The SSH agent sidecar stopped before its agent answered."
                  : `The SSH agent sidecar started, but its agent did not answer within ${Duration.toSeconds(SSH_SIDECAR_READINESS_POLICY.timeout)} seconds.`) +
                (detail === undefined ? "" : ` Last probe failure: ${detail}`),
              remediation:
                "Run `lando global:logs --service ssh-agent` to see why, fix the cause, then run `lando setup`.",
            }),
          );
        }
      }),
    );
    if (Result.isFailure(setup)) {
      const { redact } = yield* resolveSecretsRedactor({ sourceEnv: (yield* CliInvocation).env });
      const evidence = redact(setup.failure.message);
      const setupCommand =
        selectedProviderId in SYSTEM_RUNTIME_PROVIDERS
          ? `lando setup --provider=${selectedProviderId}`
          : "lando setup";
      const remediation = `Apps still start without SSH agent forwarding. Fix the cause, then rerun \`${setupCommand}\`.`;
      yield* recorder.record({ id: "shell", status: "unavailable", evidence, remediation });
      const failure = setup.failure;
      yield* publishCommandWarnings([
        {
          code: "LANDO_SSH_AGENT_UNAVAILABLE",
          message: `${evidence}${/[.!?]$/.test(evidence) ? "" : "."}`,
          remediation,
          context: {
            phase: "setup",
            error: failure._tag,
            ...(failure._tag === "SshAgentUnavailableError" ? { reason: failure.reason } : {}),
          },
        } satisfies LandoCommandWarning,
      ]);
      return;
    }
    yield* recorder.record({
      id: "shell",
      status: "satisfied",
      evidence: "Shell integration setup completed.",
    });
  } else {
    yield* recordAbsentHostIntegration(recorder, selectedProviderId, "shell", "Shell integration");
  }
});

const SHELL_PROFILE_REMEDIATION =
  "Fix the install record, then rerun `lando setup` or `lando shellenv` to finish PATH integration.";

/**
 * Keep Lando's PATH block current in the startup file of the user's shell, in that shell's
 * syntax, as the invoking user. Windows and non-interactive runs leave the profile alone. A
 * profile the user cannot write is reported, never taken over.
 */
export const runShellProfileSetupStep = Effect.fn("SetupCommand.runShellProfileSetupStep")(function* (
  input: unknown,
  userDataRoot: string,
  recorder: SetupReadinessRecorder,
) {
  if (
    process.platform === "win32" ||
    inputBooleanFlag(input, "skip-shell-integration") ||
    inputBooleanFlag(input, "no-interactive")
  ) {
    return;
  }
  const { env } = yield* CliInvocation;
  const profilePath = yield* shellProfilePath(env).pipe(
    mapFailures(
      (cause) =>
        new ShellProfileIntegrationError({
          message: `Lando could not inspect ${cause.path}.`,
          path: cause.path,
          stderr: cause.message,
          remediation: `Check access to ${cause.path}, then rerun \`lando setup\`.`,
        }),
    ),
    Effect.tapError((cause) => recorder.recordFailure("shell-profile", cause.stderr)),
  );
  const block = yield* Effect.try({
    try: () =>
      landoShellenvBlock(renderShellenv(shellProfileShellenvShell(process.platform, env), userDataRoot)),
    catch: (cause) => {
      if (!(cause instanceof ShellenvInstallRecordError)) throw cause;
      return new ShellProfileIntegrationError({
        message: "Shell profile integration failed.",
        path: cause.file,
        stderr: cause.message,
        remediation: SHELL_PROFILE_REMEDIATION,
      });
    },
  }).pipe(Effect.tapError((cause) => recorder.recordFailure("shell-profile", cause.stderr)));
  const outcome = yield* installShellProfileBlock(profilePath, block, userDataRoot).pipe(
    mapFailures(
      (cause) =>
        new ShellProfileIntegrationError({
          message: `Lando could not write its PATH block to ${profilePath}.`,
          path: profilePath,
          stderr: cause.message,
          remediation:
            cause._tag === "ShellProfileChangedError"
              ? cause.remediation
              : `Make ${profilePath} writable by your user, or set LANDO_SHELL_PROFILE to a file you own, then rerun \`lando setup\`. Lando never edits your profile as root.`,
        }),
    ),
    Effect.tapError((cause) => recorder.recordFailure("shell-profile", cause.stderr)),
  );
  // `shell` is the SSH agent sidecar's step; a separate id keeps either result from replacing the other.
  const leftUnchanged = Effect.fnUntraced(function* (
    reason: "malformed" | "unrecognized" | "foreign" | "other-syntax",
    evidence: string,
    remediation: string,
  ) {
    yield* recorder.record({ id: "shell-profile", status: "unavailable", evidence, remediation });
    yield* publishCommandWarnings([
      {
        code: "LANDO_SHELL_PROFILE_NOT_WRITTEN",
        message: evidence,
        remediation,
        context: { path: profilePath, reason },
      } satisfies LandoCommandWarning,
    ]);
  });
  switch (outcome) {
    case "malformed":
      return yield* leftUnchanged(
        outcome,
        `Shellenv markers in ${profilePath} do not pair up; Lando left the file unchanged and added no PATH block.`,
        "Correct the markers manually, then rerun `lando setup`.",
      );
    case "unrecognized":
      return yield* leftUnchanged(
        outcome,
        `A shellenv block in ${profilePath} names no data root Lando can read; Lando left the file unchanged and added no PATH block.`,
        "Fix or remove that block, then rerun `lando setup`.",
      );
    case "foreign":
      return yield* leftUnchanged(
        outcome,
        `The shellenv block in ${profilePath} belongs to another Lando data root; Lando added no PATH block for ${userDataRoot}.`,
        "Remove that block if its Lando install is gone, or set LANDO_SHELL_PROFILE to another file, then rerun `lando setup`.",
      );
    case "other-syntax":
      return yield* leftUnchanged(
        outcome,
        `The shellenv block for ${userDataRoot} in ${profilePath} is in another shell's syntax; Lando left the file unchanged.`,
        "Remove that block, then rerun `lando setup` with LANDO_SHELL_PROFILE pointing at the startup file of the shell that should load it.",
      );
    case "appended":
    case "refreshed":
    case "present":
      break;
  }
  yield* recordInstallShellProfile(
    makeLandoPaths({ userDataRoot, sources: { user: false, env: false } }).installRecordFile,
    {
      path: resolve(profilePath),
      blockSha256: sha256Hex(block),
    },
  ).pipe(
    mapFailures(
      (cause) =>
        new ShellProfileIntegrationError({
          message: `Lando could not record ${profilePath} in its install record.`,
          path: cause.file,
          stderr: cause.detail,
          remediation: SHELL_PROFILE_REMEDIATION,
        }),
    ),
    Effect.tapError((cause) => recorder.recordFailure("shell-profile", cause.stderr)),
  );
  if (
    !env.LANDO_SHELL_PROFILE &&
    /^(?:ksh|ksh93|mksh)$/u.test(env.SHELL?.split(/[\\/]/u).at(-1) ?? "") &&
    literalKshEnvPath(env) === undefined
  ) {
    yield* recorder.record({
      id: "shell-profile",
      status: "satisfied",
      evidence: `Lando's PATH block is in ${profilePath}.`,
      remediation: `If your shell does not load that file at startup, source ${profilePath} or set LANDO_SHELL_PROFILE to your startup file.`,
    });
  }
});
