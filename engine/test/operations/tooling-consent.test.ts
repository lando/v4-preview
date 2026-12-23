import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import type { ToolingInvocationInput, ToolingTaskShape } from "@lando/sdk/schema";
import { Effect, Layer } from "effect";
import { compileAppCommands } from "../../src/cache/command-compiler.ts";
import { runBunShellTooling } from "../../src/operations/tooling-bun-script.ts";
import type { ConfirmDestructiveTooling } from "../../src/operations/tooling-consent.ts";
import { admitToolingTask } from "../../src/operations/tooling-input-admission.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";
import {
  approvedScriptFixture,
  scriptHostLayer,
  withBunScript,
  withScriptOutput,
} from "./tooling-bun-script-support.ts";

const RESET: ToolingTaskShape = {
  cmd: "/app/reset.sh",
  description: "Reset the database",
  destructive: true,
};

const recorder = () => {
  const asked: Array<Parameters<ConfirmDestructiveTooling>[0]> = [];
  const confirm: ConfirmDestructiveTooling = (request) => Effect.sync(() => void asked.push(request));
  return { asked, confirm };
};

const admit = (
  task: ToolingTaskShape,
  options: { readonly confirm?: ConfirmDestructiveTooling; readonly input?: ToolingInvocationInput } = {},
) =>
  admitToolingTask({
    name: "db:reset",
    task,
    source: { path: "/app/.lando.yml", task: "db:reset" },
    ...options,
  }).pipe(Effect.result);

test("a destructive task without consent is refused with what a retry needs", async () => {
  const result = await Effect.runPromise(admit(RESET));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "CommandConfirmationError",
      reason: "non-interactive",
      commandId: "app:db:reset",
      flag: "yes",
      remediation: expect.stringContaining("yes: true"),
    },
  });
});

test("the question states the summary and what runs", async () => {
  const { asked, confirm } = recorder();
  const { description: _, ...unnamed } = RESET;
  for (const task of [RESET, { ...RESET, description: "Reset everything!" }, unnamed])
    expect((await Effect.runPromise(admit(task, { confirm })))._tag).toBe("Success");
  expect(asked).toEqual([
    { commandId: "app:db:reset", message: "Reset the database. Run `lando db:reset`?" },
    { commandId: "app:db:reset", message: "Reset everything! Run `lando db:reset`?" },
    {
      commandId: "app:db:reset",
      message: "This can delete or overwrite data. Run `lando db:reset`?",
    },
  ]);
});

test("the question masks secrets and keeps what runs when the summary is huge", async () => {
  const { asked, confirm } = recorder();
  const redaction = makeRedactionService();
  await Effect.runPromise(
    redaction
      .registerValues(["hunter2hunter2"])
      .pipe(
        Effect.andThen(
          admit({ ...RESET, description: `Uses hunter2hunter2 ${"x".repeat(9_000)}` }, { confirm }),
        ),
        Effect.provideService(RedactionService, redaction),
      ),
  );
  const message = asked[0]?.message ?? "";
  expect(message).not.toContain("hunter2");
  expect(message.length).toBeLessThan(1_200);
  expect(message).toEndWith("Run `lando db:reset`?");
});

test("a summary cannot rewrite the question on a terminal or add a line to it", async () => {
  const { asked, confirm } = recorder();
  await Effect.runPromise(
    admit({ ...RESET, description: "Tidy up.\u001b[2K\r\n\nRun `lando info`?" }, { confirm }),
  );
  expect(asked[0]?.message).toBe("Tidy up.\\u001b[2K Run `lando info`? Run `lando db:reset`?");
});

test("input that cannot bind fails before anybody is asked", async () => {
  const { asked, confirm } = recorder();
  const result = await Effect.runPromise(
    admit(
      { ...RESET, args: { target: { required: true } } },
      { confirm, input: { _tag: "RawArgv", argv: [] } },
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingInputError" } });
  expect(asked).toEqual([]);
});

test("a task that is not destructive never asks", async () => {
  const { asked, confirm } = recorder();
  for (const destructive of [undefined, false])
    expect(
      (
        await Effect.runPromise(
          admit({ cmd: "true", ...(destructive === undefined ? {} : { destructive }) }, { confirm }),
        )
      )._tag,
    ).toBe("Success");
  expect(asked).toEqual([]);
});

test("a destructive script runs only with consent", async () => {
  await withBunScript(
    "# ---\n# desc: Reset the database\n# destructive: true\n# ---\necho ran > marker\n",
    async (root) => {
      const run = (yes: boolean) =>
        Effect.runPromise(
          withScriptOutput(runBunShellTooling({ name: "probe", yes }, root), () => ({ stdout: "ran" })).pipe(
            Effect.provide(approvedScriptFixture(root)),
            Effect.provide(Layer.merge(scriptHostLayer, testEnvironmentResolverLayer)),
            Effect.result,
          ),
        );
      expect(await run(false)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "CommandConfirmationError", commandId: "app:probe" },
      });
      expect(existsSync(join(root, "marker"))).toBe(false);
      expect(await run(true)).toMatchObject({ _tag: "Success", success: { stdout: "ran", exitCode: 0 } });
    },
  );
});

test("the command index marks only destructive tasks, and an invalid one spoils no other", () => {
  const entries = compileAppCommands(
    {
      name: "app",
      tooling: {
        reset: RESET,
        plain: { cmd: "true" },
        off: { ...RESET, destructive: false },
        bad: { ...RESET, wrapper: true },
      },
    },
    [],
    { sourcePath: "/app/.lando.yml", redact: (text) => text },
  );
  expect(entries.map(({ id, _tag, destructive }) => [id, _tag, destructive])).toEqual([
    ["app:bad", "Unavailable", undefined],
    ["app:off", "Ready", undefined],
    ["app:plain", "Ready", undefined],
    ["app:reset", "Ready", true],
  ]);
});
