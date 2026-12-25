import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import corePackage from "../../package.json";
import { ensureCompiledCli } from "../_support/compiled-cli.ts";

const coreRoot = resolve(import.meta.dirname, "../..");

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runCommand = async (cmd: Array<string>, cwd = coreRoot): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd,
    cwd,
    env: {
      ...process.env,
    },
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

describe("source CLI version command", () => {
  test("prints the checkout's source-tagged version outside the repository", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "lando-source-version-"));
    try {
      const cli = join(coreRoot, "bin/lando.ts");
      const version = await runCommand([process.execPath, cli, "version"], cwd);

      expect(version.exitCode).toBe(0);
      expect(version.stderr).toBe("");
      expect(version.stdout.trim()).not.toBe("0.0.0");
      expect(version.stdout.trim()).toMatch(
        /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\+(?:[0-9A-Za-z.-]+\.)?source$/,
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform !== "linux" || process.arch !== "x64")(
  "compiled CLI version command",
  () => {
    test("prints a stamped 4.x prerelease, never the working-tree placeholder", async () => {
      const binaryPath = await ensureCompiledCli();

      // Outside any app: app commandAliases route `version` past the bare-version fast path.
      const version = await runCommand([binaryPath, "version"], tmpdir());

      expect(version.exitCode).toBe(0);
      expect(version.stdout.trim()).not.toBe("0.0.0");
      expect(version.stdout.trim()).not.toBe(corePackage.version);
      expect(version.stdout.trim()).toMatch(/^4\.\d+\.\d+/);
      expect(version.stderr).toBe("");
    }, 120_000);
  },
);
