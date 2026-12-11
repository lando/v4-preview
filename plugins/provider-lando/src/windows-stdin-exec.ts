import { serviceContainerName } from "@lando/container-runtime/plan";
// Windows stdin exec uses the Podman CLI and never enters the shared exec path
// in container-runtime/src/podman/exec.ts, so it does not receive umask
// compensation. Read-only internal probes that POST /exec directly (agent-socket
// readiness and log-file helpers) likewise bypass that path.
import { withoutPodmanRedirectsDefined } from "@lando/container-runtime/podman/managed-invocation";
import { redactDetails, standaloneSecretsRedactor } from "@lando/container-runtime/redact";
import { mapFailures, mapStreamFailures } from "@lando/sdk/command-result";
import { ServiceExecError } from "@lando/sdk/errors";
import type { AppPlanBase } from "@lando/sdk/schema";
import type { CommandSpec, ExecChunk, ExecResult, ExecTarget, ProcessRunner } from "@lando/sdk/services";
import type { Context } from "effect";
import { type Effect, Stream } from "effect";

const hostSecretsRedactor = () => standaloneSecretsRedactor({ ...process.env });

export const windowsStdinExecSpawnEnv = (
  commandEnv: Readonly<Record<string, string>> | undefined,
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, string>> => ({
  ...withoutPodmanRedirectsDefined(hostEnv),
  ...(commandEnv ?? {}),
});

type Runner = Context.Service.Shape<typeof ProcessRunner>;

export const windowsStdinExecArgs = (
  plan: AppPlanBase,
  target: ExecTarget,
  command: CommandSpec,
  connectionName: string,
): ReadonlyArray<string> => [
  "--connection",
  connectionName,
  "exec",
  "-i",
  ...(target.user === undefined ? [] : ["--user", target.user]),
  ...(command.cwd === undefined ? [] : ["--workdir", command.cwd]),
  ...Object.keys(command.env ?? {}).flatMap((name) => ["--env", name]),
  target.expectedContainerId ?? serviceContainerName(plan, target.service),
  ...command.command,
];

export const windowsStdinExec = (
  plan: AppPlanBase,
  target: ExecTarget,
  command: CommandSpec,
  input: { readonly podmanBin: string; readonly connectionName: string; readonly processRunner: Runner },
): Effect.Effect<ExecResult, ServiceExecError> =>
  input.processRunner
    .run({
      cmd: input.podmanBin,
      args: windowsStdinExecArgs(plan, target, command, input.connectionName),
      env: windowsStdinExecSpawnEnv(command.env),
      replaceEnv: true,
      ...(command.signal === undefined ? {} : { signal: command.signal }),
      ...(command.stdinStream === undefined ? {} : { stdinStream: command.stdinStream }),
    })
    .pipe(
      mapFailures(
        (cause) =>
          new ServiceExecError({
            providerId: "lando",
            operation: "exec",
            service: target.service,
            message: "Managed Windows Podman CLI could not execute the command.",
            details: redactDetails({ cause }, hostSecretsRedactor()),
            remediation: `Confirm service ${target.service} is running and the managed Windows Podman CLI can exec into it, then retry.`,
          }),
      ),
    );

export const windowsStdinExecStream = (
  plan: AppPlanBase,
  target: ExecTarget,
  command: CommandSpec,
  input: { readonly podmanBin: string; readonly connectionName: string; readonly processRunner: Runner },
): Stream.Stream<ExecChunk, ServiceExecError> =>
  input.processRunner
    .streamWithExit({
      cmd: input.podmanBin,
      args: windowsStdinExecArgs(plan, target, command, input.connectionName),
      env: windowsStdinExecSpawnEnv(command.env),
      replaceEnv: true,
      ...(command.signal === undefined ? {} : { signal: command.signal }),
      ...(command.stdinStream === undefined ? {} : { stdinStream: command.stdinStream }),
    })
    .pipe(
      Stream.map((event): ExecChunk => event),
      mapStreamFailures(
        (cause) =>
          new ServiceExecError({
            providerId: "lando",
            operation: "exec",
            service: target.service,
            message: "Managed Windows Podman CLI could not stream the command.",
            details: redactDetails({ cause }, hostSecretsRedactor()),
            remediation: `Confirm service ${target.service} is running and the managed Windows Podman CLI can stream exec into it, then retry.`,
          }),
      ),
    );
