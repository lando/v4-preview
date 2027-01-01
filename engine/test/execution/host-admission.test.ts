import { expect, expectTypeOf, test } from "bun:test";
import { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import type { ExecutionPolicy } from "@lando/sdk/execution";
import { Context, Effect, Result } from "effect";
import { ExecutionAdmission, authorizeHost, makeHostDecision } from "../../src/execution/admission.ts";
import { provideRuntime } from "../../src/runtime/observability.ts";

const workspace = process.platform === "win32" ? "C:/fixture" : "/fixture";
const secretOnly = { authorizeSecret: () => Effect.void };
const retained = Context.make(ExecutionAdmission, {
  ...secretOnly,
  authorizeHost: () => Effect.die("unexpected retained admission"),
});

test("only the current invocation may grant host work, independently of directory access", async () => {
  const operations: Array<ExecutionPolicy["operations"][number]> = ["host-argv", "service"];
  const denied = new ExecutionPolicyError({
    message: "Outside the fixture.",
    remediation: "Use the fixture.",
  });
  const dispatches: string[] = [];
  let checks = 0;
  const decision = makeHostDecision(operations, Effect.void, (cwd) =>
    Effect.suspend(() => {
      checks++;
      return cwd === workspace ? Effect.succeed(`${workspace}/canonical`) : Effect.fail(denied);
    }),
  );
  operations.push("host-shell");
  const caller = { ...secretOnly, authorizeHost: decision };
  const receive = (kind: Parameters<typeof authorizeHost>[0], cwd: string) =>
    provideRuntime(
      authorizeHost(kind, cwd).pipe(Effect.tap((path) => Effect.sync(() => dispatches.push(path)))),
      retained,
    );
  const run = (
    kind: Parameters<typeof authorizeHost>[0],
    cwd: string,
    admission: Context.Service.Shape<typeof ExecutionAdmission>,
  ) =>
    Effect.runPromise(
      receive(kind, cwd).pipe(Effect.provideService(ExecutionAdmission, admission), Effect.result),
    );
  expectTypeOf<Effect.Error<ReturnType<typeof authorizeHost>>>().toEqualTypeOf<
    ExecutionPolicyError | ExecutionSessionClosedError
  >();
  for (const result of [
    await run("host-shell", workspace, caller),
    await run("host-argv", workspace, secretOnly),
    await run("host-argv", "relative", caller),
    await run("host-argv", workspace, {
      ...secretOnly,
      authorizeHost: makeHostDecision(["host-argv"], Effect.void, () => Effect.succeed("relative")),
    }),
  ])
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(ExecutionPolicyError);
  expect(checks).toBe(0);
  const outside = await run("host-argv", `${workspace}-other`, caller);
  expect(Result.isFailure(outside) && outside.failure).toBe(denied);
  expect(dispatches).toEqual([]);
  await run("host-argv", workspace, caller);
  await Effect.runPromise(receive("host-shell", "legacy"));
  expect(dispatches).toEqual([`${workspace}/canonical`, "legacy"]);
  expect(checks).toBe(2);
});

test("host admission preserves a typed close before or during directory validation", async () => {
  const closed = new ExecutionSessionClosedError({ message: "Closed.", remediation: "Open a fixture." });
  let open = true;
  let checks = 0;
  const decision = makeHostDecision(
    ["host-shell"],
    Effect.suspend(() => (open ? Effect.void : Effect.fail(closed))),
    (cwd) =>
      Effect.sync(() => {
        checks++;
        open = false;
        return cwd;
      }),
  );
  const check = decision("host-shell", workspace);
  for (let i = 0; i < 2; i++) {
    const result = await Effect.runPromise(Effect.result(check));
    expect(Result.isFailure(result) && result.failure).toBe(closed);
  }
  expect(checks).toBe(1);
});
