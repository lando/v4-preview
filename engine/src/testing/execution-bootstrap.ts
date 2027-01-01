import { ExecutionCapabilityUnavailableError, ExecutionPolicyError } from "@lando/sdk/errors";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import { HostEnvironment, ProcessRunner, RuntimeCwd, ShellRunner } from "@lando/sdk/services";
import { Effect, Layer, Option, Schema, Stream } from "effect";
import { ExecutionAdmission } from "../execution/admission.ts";
import { admittedShellRun } from "../execution/shell-receiver.ts";
import { retainExecutionOwner } from "../runtime/execution-owner.ts";
import { streamArgvCommand } from "../services/shell-script-stream.ts";

const refused = () =>
  new ExecutionPolicyError({
    message: "The bootstrap probe requires its own synthetic runners.",
    remediation: "Install the matching fixture layer.",
  });

export const makeBootstrapProbe = () => {
  const counts = { acquisitions: 0, releases: 0, argv: 0, shell: 0 };
  const unexpected = () => Effect.die("Unexpected bootstrap probe operation");
  const runner = Object.freeze(
    ProcessRunner.of({
      run: unexpected,
      stream: () => Stream.die("Unexpected stream"),
      streamWithExit: () => {
        counts.argv++;
        return Stream.make({ exitCode: 0 });
      },
    }),
  );
  const shell = Object.freeze(
    ShellRunner.of({
      exec: unexpected,
      run: () => {
        counts.shell++;
        return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
      },
      runScript: unexpected,
      interactive: unexpected,
    }),
  );
  const layer = Layer.merge(
    Layer.effect(
      ProcessRunner,
      Effect.acquireRelease(
        Effect.sync(() => {
          counts.acquisitions++;
          return runner;
        }),
        () => Effect.sync(() => void counts.releases++),
      ),
    ),
    Layer.succeed(ShellRunner, shell),
  );

  const checkRunners = Effect.gen(function* () {
    const process = yield* Effect.serviceOption(ProcessRunner);
    const commands = yield* Effect.serviceOption(ShellRunner);
    if (Option.isNone(process) || Option.isNone(commands))
      return yield* new ExecutionCapabilityUnavailableError({
        capability: "minimal",
        message: "Host execution requires the minimal bootstrap tier.",
        remediation: 'Use bootstrap: "minimal" with the probe layer.',
      });
    if (process.value !== runner || commands.value !== shell || counts.acquisitions !== 1 || counts.releases)
      return yield* refused();
    return commands.value;
  });
  const probe = Effect.gen(function* () {
    yield* checkRunners;
    const root = yield* RuntimeCwd;
    const options = Schema.decodeUnknownSync(ExecutionSessionOptions)({
      workspaceRoot: root,
      policy: { sourceRoots: [root], operations: ["host-argv", "host-shell"] },
    });
    const owner = yield* retainExecutionOwner(options, () =>
      Effect.gen(function* () {
        const checkedShell = yield* checkRunners;
        if (!(yield* ExecutionAdmission)) return yield* refused();
        const cwd = yield* RuntimeCwd;
        yield* streamArgvCommand(
          ["inert", "one argument"],
          { cwd },
          { tool: "fixture", redaction: { substring: [] } },
        );
        yield* admittedShellRun(checkedShell)("inert shell", { cwd });
        return (yield* Effect.currentSpan).name === "fixture.invoke";
      }),
    ).pipe(Effect.provideService(HostEnvironment, {}));
    // The invocation must use the captured pair even when the caller supplies different services.
    return yield* owner
      .invoke({ name: "fixture" }, undefined)
      .pipe(
        Effect.provideService(ProcessRunner, { ...runner }),
        Effect.provideService(ShellRunner, { ...shell }),
        Effect.withSpan("fixture.invoke"),
      );
  });
  return { layer, probe, counts: () => ({ ...counts }) };
};
