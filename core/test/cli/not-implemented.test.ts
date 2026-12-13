import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import {
  builtInCommandEntries,
  unavailableBuiltInCommandIds,
} from "../../src/cli/built-in-command-registry.ts";
import { type RunResult, runSource } from "./subprocess-support.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

const runCli = (args: ReadonlyArray<string>): Promise<RunResult> => runSource({ root: repoRoot }, args);

const parseErrorEnvelope = (
  stdout: string,
): { readonly command?: string; readonly error?: { readonly _tag?: string } } | undefined => {
  if (stdout.trim().length === 0) return undefined;
  return JSON.parse(stdout) as { readonly command?: string; readonly error?: { readonly _tag?: string } };
};

type CommandWithArgs = {
  readonly args?: Readonly<Record<string, { readonly required?: boolean }>>;
  readonly flags?: Readonly<Record<string, { readonly required?: boolean }>>;
};

const invocationArgs = (commandId: string): ReadonlyArray<string> => {
  const command: CommandWithArgs = builtInCommandEntries.find((entry) => entry.id === commandId)?.meta ?? {};
  const flags = Object.entries(command.flags ?? {})
    .filter(([, flag]) => flag.required === true)
    .map(([name]) => `--${name}=placeholder`);
  const args = Object.values(command.args ?? {})
    .filter((arg) => arg.required === true)
    .map(() => "placeholder");
  return [...flags, ...args];
};

describe("deferred OCLIF commands", () => {
  test("exit with a structured NotImplementedError", async () => {
    expect(unavailableBuiltInCommandIds.length).toBeGreaterThan(0);

    for (const commandId of unavailableBuiltInCommandIds) {
      const result = await runCli([commandId, ...invocationArgs(commandId)]);

      expect(result.exitCode, commandId).not.toBe(0);
      expect(result.stderr, commandId).toContain("NotImplementedError");
      expect(result.stderr, commandId).toContain(`commandId: ${commandId}`);
      expect(result.stderr, commandId).toContain("available");
    }
  }, 120_000);

  test("reject unknown flags before deferred command dispatch", async () => {
    const result = await runCli(["meta:events:follow", "--detect"]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("UnknownCliFlagError");
    expect(result.stderr).toContain("commandId: meta:events:follow");
    expect(result.stderr).toContain("Remove the unknown flag");
  });

  test("return structured remediation when invoked with universal format flags", async () => {
    const result = await runCli(["meta:events:follow", "--format", "json"]);
    const envelope = parseErrorEnvelope(result.stdout);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.exitCode).not.toBe(0);
    expect(envelope?.error?._tag ?? output).toContain("NotImplementedError");
    expect(envelope?.command ?? output).toContain("meta:events:follow");
    expect(output).not.toContain("Nonexistent flag");
  }, 60_000);
});
