import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { HEAVY_ENV } from "../../../scripts/heavy-command-plan.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

describe("heavy-command CLI", () => {
  const env = (): Record<string, string | undefined> => {
    const { [HEAVY_ENV.held]: _held, ...rest } = process.env;
    return { ...rest, CI: "1" };
  };
  const capture = async (command: readonly string[]) => {
    const child = Bun.spawn([...command], { cwd: repoRoot, env: env(), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    await child.exited;
    return { stdout, stderr, exitCode: child.exitCode, signalCode: child.signalCode };
  };
  const script = (body: string): readonly string[] => [process.execPath, "-e", body];
  const wrapped = (command: readonly string[]) => [
    process.execPath,
    "scripts/heavy-command.ts",
    "probe",
    "--",
    ...command,
  ];

  test.each([
    ["a passing", script('process.stdout.write("out\\n"); process.stderr.write("err\\n")')],
    ["a failing", script('process.stdout.write("out\\n"); process.stderr.write("err\\n"); process.exit(3)')],
    ["a signalled", script('process.stdout.write("out\\n"); process.kill(process.pid, "SIGTERM")')],
  ])("in CI it passes %s command's output and ending through unchanged", async (_name, command) => {
    expect(await capture(wrapped(command))).toEqual(await capture(command));
  });

  test.each([
    ["passing through in CI", { CI: "1" }],
    ["limited", { CI: undefined }],
  ])("a missing command prints a shell-style line and exits 127 when %s", async (_name, overrides) => {
    const child = Bun.spawn([...wrapped(["lando-heavy-no-such-command", "--flag"])], {
      cwd: repoRoot,
      env: { ...env(), ...overrides },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code: await child.exited, stdout, stderr }).toEqual({
      code: 127,
      stdout: "",
      stderr: "heavy-command: lando-heavy-no-such-command: command not found\n",
    });
  });
});
