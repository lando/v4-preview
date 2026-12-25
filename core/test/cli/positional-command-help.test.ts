import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Effect, Schema } from "effect";
import { resolveBuiltInCommand } from "../../src/cli/built-in-command-registry.ts";
import { type CommandHelpSpec, commandHelpPage } from "../../src/cli/cli-help.ts";
import { builtInCommandNames } from "../../src/cli/cold-help.ts";
import { renderHelpPage } from "../../src/cli/help-page.ts";
import { cyan, dim } from "../../src/cli/help-style.ts";
import { pluginCommandHelpPage } from "../../src/cli/plugin-owned-command-input.ts";

/** Built-in help as dispatch renders it, with the names the command namespace gives the command. */
const renderHelp = (spec: CommandHelpSpec, styled = false) =>
  renderHelpPage(commandHelpPage(spec, builtInCommandNames(spec.id)), { styled });

test("#2040 command help lists positional metadata after flags in declared order", () => {
  const spec = {
    id: "example:deploy",
    summary: "Deploy an artifact.",
    flags: { force: { type: "boolean" } },
    args: {
      target: { description: "Deployment target.", options: ["local", "remote"], required: true },
      artifact: { description: "Artifact path." },
      extra: {},
    },
  } satisfies CommandHelpSpec;

  const help = renderHelp(spec);

  expect(help.split("\nARGUMENTS\n")[1]?.split("\n\n")[0]).toBe(
    `  target    ${spec.args.target.description} (local, remote) [required]\n` +
      `  artifact  ${spec.args.artifact.description}\n  extra`,
  );
  expect(help).toContain("\nFLAGS\n");
  expect(help.indexOf("\nARGUMENTS\n")).toBeGreaterThan(help.indexOf("\nFLAGS\n"));
});

test.each([undefined, {}])("omits ARGUMENTS when args are %j", (args) => {
  const help = renderHelp({
    id: "example:inspect",
    summary: "Inspect an artifact.",
    ...(args === undefined ? {} : { args }),
  });

  expect(help).not.toContain("\nARGUMENTS\n");
});

test.each(["exec", "init"])("#2040 built-in %s help renders its declared argument descriptions", (id) => {
  const entry = resolveBuiltInCommand(id);
  if (entry === undefined) throw new Error(`Missing built-in ${id}`);

  const help = renderHelp(entry.meta);

  const argumentsBody = help.split("\nARGUMENTS\n")[1]?.split("\n\n")[0];
  expect(argumentsBody).toBeDefined();
  for (const [name, arg] of Object.entries(entry.meta.args ?? {})) {
    expect(argumentsBody?.replace(/ {2,}/gu, "  ")).toContain(`  ${name}  ${arg.description}`);
  }
});

test("config --help renders its declared subcommand choices", () => {
  const result = Bun.spawnSync(
    [process.execPath, resolve(import.meta.dirname, "../../bin/lando.ts"), "config", "--help"],
    {
      cwd: tmpdir(),
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().split("\nARGUMENTS\n")[1]).toContain(
    "(view, get, set, unset, edit, validate, describe, telemetry, translate)",
  );
});

test("styles the ARGUMENTS heading like other command sections", () => {
  const spec = {
    id: "example:inspect",
    summary: "Inspect an artifact.",
    args: { file: {} },
  } satisfies CommandHelpSpec;

  const help = renderHelp(spec, true);

  expect(help).toContain(`\n${dim("ARGUMENTS")}\n  ${cyan("file")}`);
});

test.each([false, true])("#2040 plugin argument help preserves descriptions with required=%s", (required) => {
  const spec = {
    id: "example:dump",
    namespace: "example",
    bootstrap: "plugins",
    args: {
      file: { type: "string", description: "Dump file.", required, stdio: "stdout" },
    },
    resultSchema: Schema.Void,
    run: () => Effect.void,
  } satisfies ExecutableCommandSpec;

  const help = renderHelpPage(pluginCommandHelpPage(spec), { styled: false });

  expect(help.split("\nARGUMENTS\n")[1]?.split("\n\n")[0]).toBe(
    `  file  Dump file. Use - to write to stdout.${required ? " [required]" : ""}`,
  );
  expect(help).toContain(required ? "<FILE>" : "[FILE]");
});

test("command help derives stdin guidance even without a base description", () => {
  const help = renderHelp({
    id: "example:read",
    summary: "Read a payload.",
    args: { file: { stdio: "stdin" } },
  });
  expect(help).toContain("\n  file  Use - to read from stdin.\n");
});
