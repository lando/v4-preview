import { expect, expectTypeOf, test } from "bun:test";
import { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import type { ExecutionPolicy } from "@lando/sdk/execution";
import { Context, Effect, Result } from "effect";
import {
  ExecutionAdmission,
  authorizeHost,
  makeHostDecision,
  preflightHost,
} from "../../src/execution/admission.ts";
import { provideRuntime } from "../../src/runtime/observability.ts";

const workspace = process.platform === "win32" ? "C:/fixture" : "/fixture";
const secretOnly = { authorizeSecret: () => Effect.void };
const retained = Context.make(ExecutionAdmission, {
  ...secretOnly,
  authorizeHost: () => Effect.die("unexpected retained admission"),
  preflightHost: () => Effect.die("unexpected retained admission"),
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
  const caller = { ...secretOnly, ...decision };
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
      ...makeHostDecision(["host-argv"], Effect.void, () => Effect.succeed("relative")),
    }),
  ])
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(ExecutionPolicyError);
  const preflight = (kind: Parameters<typeof preflightHost>[0]) =>
    provideRuntime(preflightHost(kind), retained);
  await Effect.runPromise(preflight("host-argv").pipe(Effect.provideService(ExecutionAdmission, caller)));
  await Effect.runPromise(preflight("host-shell"));
  for (const [kind, admission] of [
    ["host-shell", caller],
    ["host-argv", secretOnly],
    ["host-argv", { ...secretOnly, authorizeHost: decision.authorizeHost }],
  ] as const) {
    const result = await Effect.runPromise(
      preflight(kind).pipe(Effect.provideService(ExecutionAdmission, admission), Effect.result),
    );
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(ExecutionPolicyError);
  }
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
  const preflight = preflightHost("host-shell").pipe(
    Effect.provideService(ExecutionAdmission, { ...secretOnly, ...decision }),
  );
  const check = decision.authorizeHost("host-shell", workspace);
  await Effect.runPromise(preflight);
  expect(checks).toBe(0);
  open = false;
  for (const operation of [preflight, Effect.asVoid(check)]) {
    const result = await Effect.runPromise(Effect.result(operation));
    expect(Result.isFailure(result) && result.failure).toBe(closed);
  }
  expect(checks).toBe(0);
  open = true;
  for (let i = 0; i < 2; i++) {
    const result = await Effect.runPromise(Effect.result(check));
    expect(Result.isFailure(result) && result.failure).toBe(closed);
  }
  expect(checks).toBe(1);
});
