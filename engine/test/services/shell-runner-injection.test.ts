import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import { EventService, ProcessRunner, type ProcessSpawnOptions, ShellRunner } from "@lando/sdk/services";
import { Effect, Exit, Layer, Result, Scope, Stream } from "effect";
import { ExecutionAdmission, makeHostDecision } from "../../src/execution/admission.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import * as BunShellRunner from "../../src/services/shell-runner.ts";
import { testRedactionLayer } from "../redaction.ts";

test("the streamed shell fails without embedding the command or a fabricated exit when the child status is absent", async () => {
  const runner = ProcessRunner.of({
    run: () => Effect.die("unexpected collected process"),
    stream: () => Stream.die("unexpected output stream"),
    streamWithExit: () => Stream.empty,
  });
  const shell = BunShellRunner.layer(() => {
    throw new TypeError("Unexpected interactive shell");
  }).pipe(Layer.provide(Layer.succeed(ProcessRunner, runner)));
  const error = await Effect.runPromise(
    Effect.flatMap(ShellRunner, (service) => service.exec("echo private-source")).pipe(
      Effect.provide(shell),
      Effect.flip,
    ),
  );
  expect(error).toMatchObject({ _tag: "ShellExecError", cause: { _tag: "ProcessExecError" } });
  expect(error).not.toHaveProperty("exitCode");
  expect(JSON.stringify(error)).not.toContain("private-source");
});

test.each([true, false])(
  "both shell paths retain the injected process runner with capture=%s",
  async (capture) => {
    const root = await mkdtemp(join(tmpdir(), "lando-shell-injected-"));
    const script = join(root, "injected.bun.sh");
    const calls: ProcessSpawnOptions[] = [];
    const result = { exitCode: 0, stdout: "injected-result", stderr: "injected-diagnostic" };
    const record = (input: ProcessSpawnOptions) =>
      Effect.sync(() => {
        calls.push(input);
        return result;
      });
    const runner = ProcessRunner.of({
      run: record,
      stream: (input) =>
        Stream.unwrap(
          record(input).pipe(
            Effect.as(
              Stream.make({ kind: "stdout" as const, chunk: new TextEncoder().encode(result.stdout) }),
            ),
          ),
        ),
      streamWithExit: (input) =>
        Stream.unwrap(
          record(input).pipe(
            Effect.as(
              Stream.fromIterable([
                { kind: "stdout" as const, chunk: new TextEncoder().encode(result.stdout) },
                { kind: "stderr" as const, chunk: new TextEncoder().encode(result.stderr) },
                { exitCode: result.exitCode },
              ]),
            ),
          ),
        ),
    });
    try {
      await writeFile(script, "exit 93\n");
      const shell = BunShellRunner.layer(() => {
        throw new TypeError("Unexpected interactive shell");
      }).pipe(Layer.provide(Layer.succeed(ProcessRunner, runner)));
      const outputs = await Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* ShellRunner;
          const options = { cwd: root, capture, env: { PWD: "" } };
          return [yield* service.exec("exit 94", options), yield* service.runScript(script, options)];
        }).pipe(Effect.provide(shell)),
      );
      expect(outputs).toEqual([result, result]);
      expect(calls).toHaveLength(2);
      expect(calls.every((input) => input.env?.PWD === "" && input.env?.BUN_BE_BUN === "1")).toBe(true);
      expect(calls[0]?.args).toContain("exec");
      expect(calls[1]?.args).toContain(script);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("the built-in shell checks the current owner before every call, including capture", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-admitted-shell-"));
  try {
    const canonical = await realpath(root);
    const requested = join(canonical, "alias");
    const calls: ProcessSpawnOptions[] = [];
    const runner = ProcessRunner.of({
      run: (options) => {
        calls.push(options);
        return Effect.succeed({ exitCode: 0, stdout: "fixture", stderr: "" });
      },
      stream: () => Stream.die("unexpected stream"),
      streamWithExit: () => Stream.die("unexpected stream"),
    });
    const layer = BunShellRunner.layer(() => {
      throw new Error("unexpected REPL");
    }).pipe(Layer.provide(Layer.succeed(ProcessRunner, runner)));
    const closed = new ExecutionSessionClosedError({
      message: "Closed.",
      remediation: "Open a new session.",
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const shell = yield* ShellRunner;
        const checked: string[] = [];
        const admission = {
          authorizeSecret: () => Effect.die("unexpected secret"),
          authorizeHost: (kind: string, path: string) => {
            if (kind !== "host-shell" || (path !== requested && path !== canonical))
              return Effect.fail(
                new ExecutionPolicyError({ message: "Denied.", remediation: "Check permissions." }),
              );
            checked.push(path);
            return Effect.succeed(canonical);
          },
        };
        const options = { cwd: requested, capture: true };
        for (const dispatch of [shell.exec, shell.run]) {
          const call = dispatch("probe", options);
          const refused = yield* call.pipe(
            Effect.provideService(ExecutionAdmission, { authorizeSecret: admission.authorizeSecret }),
            Effect.flip,
          );
          expect(refused).toBeInstanceOf(ExecutionPolicyError);
          const stopped = yield* call.pipe(
            Effect.provideService(ExecutionAdmission, {
              ...admission,
              authorizeHost: () => Effect.fail(closed),
            }),
            Effect.flip,
          );
          expect(stopped).toBe(closed);
          const missing = yield* dispatch("probe").pipe(
            Effect.provideService(ExecutionAdmission, admission),
            Effect.flip,
          );
          expect(missing).toBeInstanceOf(ExecutionPolicyError);
          const result = yield* call.pipe(Effect.provideService(ExecutionAdmission, admission));
          expect(result.stdout).toBe("fixture");
        }
        expect(checked).toEqual([requested, canonical, requested, canonical]);
        const script = yield* shell
          .runScript("never-read", options)
          .pipe(Effect.provideService(ExecutionAdmission, admission), Effect.flip);
        expect(script).toBeInstanceOf(ExecutionPolicyError);
        const interactive = yield* shell
          .interactive({ cwd: requested, resolveSecret: () => Effect.die("unexpected secret") })
          .pipe(Effect.provideService(ExecutionAdmission, admission), Effect.flip);
        expect(interactive).toBeInstanceOf(ExecutionPolicyError);
        expect(calls.map((call) => call.cwd)).toEqual([canonical, canonical]);
      }).pipe(Effect.provide(layer)),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["closed", "changed", "allowed"] as const)(
  "built-in shell rechecks after the pre-shell observer (%s)",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "lando-shell-observer-"));
    try {
      const cwd = await realpath(root);
      const scope = await Effect.runPromise(Scope.make());
      const closed = new ExecutionSessionClosedError({ message: "Closed.", remediation: "Reopen." });
      const trace: string[] = [];
      const runner = ProcessRunner.of({
        run: () => Effect.die("unexpected capture"),
        stream: () => Stream.die("unexpected stream"),
        streamWithExit: (request) => {
          trace.push("dispatch");
          expect(request.cwd).toBe(cwd);
          return Stream.make({ exitCode: 0 });
        },
      });
      const layer = BunShellRunner.layer(() => {
        throw new Error("unexpected REPL");
      }).pipe(Layer.provide(Layer.succeed(ProcessRunner, runner)));
      const observer = Layer.mock(EventService, {
        publish: (event) =>
          Effect.gen(function* () {
            trace.push(event._tag);
            if (event._tag === "pre-shell-exec" && mode === "closed") yield* Scope.close(scope, Exit.void);
          }),
      });
      const { authorizeHost } = makeHostDecision(
        ["host-shell"],
        Effect.suspend(() => (scope.state._tag === "Closed" ? Effect.fail(closed) : Effect.void)),
        (path) => Effect.succeed(mode === "changed" && trace.length > 0 ? join(cwd, "changed") : path),
      );
      const result = await Effect.runPromise(
        Effect.flatMap(ShellRunner, (shell) => shell.exec("fixture", { cwd })).pipe(
          Effect.provide(Layer.mergeAll(layer, observer, testRedactionLayer([]))),
          Effect.provideService(HostExecutionDefaults, { cwd, env: {}, platform: "linux" }),
          Effect.provideService(ExecutionAdmission, {
            authorizeHost,
            authorizeSecret: () => Effect.die("unexpected"),
          }),
          Effect.result,
        ),
      );
      if (mode === "allowed") {
        expect(trace).toEqual(["pre-shell-exec", "dispatch", "post-shell-exec"]);
        expect(Result.getOrThrow(result).exitCode).toBe(0);
      } else {
        expect(trace).toEqual(["pre-shell-exec"]);
        const error = Result.getOrThrow(Result.flip(result));
        if (mode === "closed") expect(error).toBe(closed);
        else expect(error).toBeInstanceOf(ExecutionPolicyError);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
