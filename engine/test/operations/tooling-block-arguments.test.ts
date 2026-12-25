import { describe, expect, test } from "bun:test";
import type { ToolingInvocationInput, ToolingTaskShape } from "@lando/sdk/schema";
import { ShellRunner } from "@lando/sdk/services";
import { TestRuntimeProvider, makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Result } from "effect";
import { runHostToolingWith } from "../../src/services/host-tooling-engine.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import * as BunShellRunner from "../../src/services/shell-runner.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";
import { admitAndCompileTooling } from "./compile-tooling-fixture.ts";

const hostLayer = Layer.mergeAll(
  BunShellRunner.layerWithPrivateFileAccess(() => {
    throw new TypeError("unused REPL");
  }).pipe(Layer.provide(Layer.merge(PrivateFileAccessService.layer, BunProcessRunner.layer))),
  testEnvironmentResolverLayer,
);

const compile = (task: ToolingTaskShape, input: ToolingInvocationInput) =>
  admitAndCompileTooling({
    name: "say",
    lookupKey: "say",
    task,
    source: { path: "/app/.lando.yml", task: "say" },
    input,
  });

/** Runs the compiled task the way its target does: `sh` for a container, Lando's Bun Shell for the host. */
const runTask = async (service: string, task: ToolingTaskShape, argv: readonly string[]) => {
  const [invocation] = (
    await Effect.runPromise(compile({ service, ...task }, { _tag: "RawArgv", argv: [...argv] }))
  ).invocations;
  if (invocation === undefined) throw new Error("The task compiled to no invocation");
  if (service === ":host") {
    const { exitCode, stdout } = await Effect.runPromise(
      Effect.flatMap(ShellRunner, (shell) =>
        runHostToolingWith(shell, invocation, makeExecutableAppPlanFixture(), TestRuntimeProvider),
      ).pipe(Effect.provide(hostLayer), Effect.scoped),
    );
    return { exitCode, stdout };
  }
  const child = Bun.spawnSync([...(invocation.commands[0] ?? [])]);
  return { exitCode: child.exitCode, stdout: child.stdout.toString() };
};

const targets = process.platform === "win32" ? [":host"] : ["web", ":host"];

describe.each(targets)("a block command in %s", (service) => {
  const inputs = {
    args: { to: {} },
    flags: { loud: { boolean: true }, tone: {} },
  } satisfies ToolingTaskShape;

  test.each([
    { called: "an arg", task: inputs, argv: ["two words"], added: " two words" },
    { called: "a flag", task: inputs, argv: ["--loud"], added: " --loud" },
    { called: "a default", task: { flags: { tone: { default: "warm" } } }, argv: [], added: " --tone=warm" },
    { called: "undeclared input", task: {}, argv: ["a", "--b"], added: " a --b" },
    { called: "nothing", task: inputs, argv: [], added: "" },
  ])("called with $called gives the words to its last command", async ({ task, argv, added }) => {
    expect(await runTask(service, { ...task, cmd: "echo one\n" }, argv)).toEqual({
      exitCode: 0,
      stdout: `one${added}\n`,
    });
    expect(await runTask(service, { ...task, cmd: "echo one\necho two\n" }, argv)).toEqual({
      exitCode: 0,
      stdout: `one\ntwo${added}\n`,
    });
  });

  test.each([
    { ending: "extra blank lines", cmd: "echo one\n\n  \n", stdout: "one word\n" },
    { ending: "a line continuation", cmd: "echo one \\\n", stdout: "one word\n" },
    { ending: "an escaped backslash", cmd: "echo one\\\\\n", stdout: "one\\ word\n" },
    { ending: "a comment after the command", cmd: "echo one # note\n", stdout: "one word\n" },
    { ending: "comment lines", cmd: "echo '#one'\n# note #1\n  # note 2\n", stdout: "#one word\n" },
    { ending: "a comment and no newline", cmd: "echo one # note", stdout: "one word\n" },
    { ending: "a pipe", cmd: "echo one |\n", argv: ["cat"], stdout: "one\n" },
    { ending: "&&", cmd: "echo one &&\n", argv: ["echo", "two"], stdout: "one\ntwo\n" },
    { ending: "a semicolon", cmd: "echo one;\n", argv: ["echo", "two"], stdout: "one\ntwo\n" },
    { ending: "a command substitution", cmd: "echo $(echo one)\n", stdout: "one word\n" },
    { ending: "a reserved word as an argument", cmd: "echo done\n", stdout: "done word\n" },
  ])("that ends with $ending places the words", async ({ cmd, argv = ["word"], stdout }) => {
    expect(await runTask(service, { cmd }, argv)).toEqual({ exitCode: 0, stdout });
  });

  test("that ends with a closed if block refuses words and still runs without them", async () => {
    const task = { service, cmd: "if true; then\n  echo one\nfi\n" };
    expect(await runTask(service, task, [])).toEqual({ exitCode: 0, stdout: "one\n" });
    const refused = await Effect.runPromise(
      Effect.result(compile(task, { _tag: "RawArgv", argv: ["word"] })),
    );
    expect(Result.isFailure(refused) && refused.failure).toMatchObject({
      _tag: "ToolingCompileError",
      message: expect.stringContaining("ends with `fi`"),
    });
  });
});

describe.skipIf(process.platform === "win32")("a container block that sh alone supports", () => {
  test.each([
    { ending: "a here-document", cmd: "cat <<EOF\none\nEOF\n" },
    { ending: "`done`", cmd: "for n in one; do\n  echo $n\ndone\n" },
    { ending: "`esac`", cmd: "case one in\n  one) echo one ;;\nesac\n" },
    { ending: "`}`", cmd: "{\n  echo one\n}\n" },
    { ending: "`)`", cmd: "(\n  echo one\n)\n" },
  ])("ending with $ending refuses words and still runs without them", async ({ ending, cmd }) => {
    expect(await runTask("web", { cmd }, [])).toEqual({ exitCode: 0, stdout: "one\n" });
    const refused = await Effect.runPromise(
      Effect.result(compile({ service: "web", cmd }, { _tag: "RawArgv", argv: ["word"] })),
    );
    expect(Result.isFailure(refused) && refused.failure).toMatchObject({
      _tag: "ToolingCompileError",
      message: expect.stringContaining(`ends with ${ending}`),
    });
  });

  test('keeps a here-document that places "$@" itself', async () => {
    const cmd = 'echo "$@"\ncat <<EOF\none\nEOF\n';
    expect(await runTask("web", { cmd }, ["word"])).toEqual({ exitCode: 0, stdout: "word\none\n" });
  });
});
