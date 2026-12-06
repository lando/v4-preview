import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { runCli } from "../../src/cli/index.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(repoRoot, "core/bin/lando.ts");
const runSourcePath = resolve(repoRoot, "core/src/cli/run.ts");

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runSourceCli = async (args: ReadonlyArray<string>): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd: [process.execPath, cliEntry, ...args],
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

describe("native CLI dispatch unification", () => {
  test("source and compiled entries delegate to the native dispatcher", async () => {
    // Given the shipping dispatcher module.
    const source = await Bun.file(runSourcePath).text();

    // When its imports and public runner are inspected.
    const runCliSource = source.slice(source.indexOf("export const runCli ="));

    // Then no source-only OCLIF dispatch path remains.
    expect(source).not.toContain('import { execute } from "@oclif/core"');
    expect(runCliSource).not.toMatch(/\bexecute\s*\(/);
    expect(runCliSource).toMatch(
      /\brunCompiledCli\s*\(\s*options\.argv\s*,\s*options\.signal\s*,\s*options\.hostProxy\s*,\s*\w+\s*[,)]/,
    );
  });

  test("implemented built-ins execute their resolved catalog entry without topic switch tables", async () => {
    // Given the shipping dispatcher module.
    const source = await Bun.file(runSourcePath).text();

    // When its production imports and terminal dispatch are inspected.
    const executableSource = source.slice(source.indexOf("const runCompiledCli ="));

    // Then implemented commands use one generic catalog-entry executor.
    expect(source).toContain('import { runBuiltInCommand } from "./run-built-in-command"');
    expect(executableSource).toMatch(
      /\brunBuiltInCommand\s*\(\s*\w+\s*,\s*\w+\s*,\s*\w+\s*,\s*\w+\s*,\s*\w+\s*\)/,
    );
    expect(source).not.toContain('from "./dispatch-app"');
    expect(source).not.toContain('from "./dispatch-apps"');
    expect(source).not.toContain('from "./dispatch-meta"');
  });

  test("source entry uses native argument validation", async () => {
    // Given an argument rejected by the native app:shell adapter.
    const args = ["shell", "web"] as const;

    // When the source entry dispatches it.
    const result = await runSourceCli(args);

    // Then native validation, not OCLIF topic resolution, reports the failure.
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Unexpected argument: web");
    expect(result.stderr).toContain("Example: lando shell [--service SERVICE]");
    expect(result.stderr).not.toContain("COMMAND_NOT_FOUND");
  }, 30_000);

  test.each(["shell", "shellenv"])(
    "rejects surplus %s positionals after -- before listing JSON keys",
    async (name) => {
      const io = createBufferedRendererIO();
      const exitCodes: number[] = [];
      await runCli({
        rootUrl: "",
        argv: [name, "--json", "--", "extra"],
        context: { cwd: repoRoot, env: {}, io, setExitCode: (code) => exitCodes.push(code) },
      });
      expect(exitCodes).toEqual([2]);
      expect(JSON.parse(io.stdout())).toMatchObject({
        ok: false,
        error: {
          _tag: "InvalidCliInvocationError",
          message: "Unexpected argument: extra",
          remediation: expect.stringContaining(`Example: lando ${name}`),
        },
      });
    },
  );

  test("source entry returns the version result envelope", async () => {
    // Given the canonical version command in machine-output mode.
    const args = ["meta:version", "--format=json"] as const;

    // When the source entry dispatches it.
    const result = await runSourceCli(args);

    // Then it returns a successful schema-shaped envelope.
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      apiVersion: "v4",
      command: "meta:version",
      ok: true,
      result: { core: expect.any(String) },
    });
    expect(result.stderr).toBe("");
  }, 60_000);
});
