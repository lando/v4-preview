import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runRuleSet } from "../../../scripts/boundary/engine.ts";
import { cliSpawnEnvRule } from "../../../scripts/boundary/rules/cli-spawn-env.ts";

/** Fixture files; a line ending in `// refused` is one the rule must report, every other line passes. */
const fixtures = {
  "core/test/support.ts": `import { resolve } from "node:path";
export const sourceCli = resolve(import.meta.dirname, "../bin/lando.ts");
export const runWrapped = (cmd: string[], env?: Record<string, string>) =>
  Bun.spawn({ cmd, ...(env === undefined ? {} : { env }) }); // refused
export const runAnything = (cmd: string[]) => Bun.spawn(cmd);
`,
  "core/test/launches.test.ts": `import { resolve } from "node:path";
import { ensureCompiledCli } from "./_support/compiled-cli.ts";
import { runAnything, runWrapped, sourceCli } from "./support.ts";
const cliEntry = resolve(import.meta.dirname, "../bin/lando.ts");
const cliArgv = (args: string[]) => [process.execPath, cliEntry, ...args];
let binary: string;
binary = await ensureCompiledCli();
const flag = Math.random() > 0.5;
Bun.spawn([process.execPath, cliEntry, "version"]); // refused
Bun.spawnSync({ cmd: [process.execPath, sourceCli], stdout: "pipe" }); // refused
Bun.spawn(cliArgv(["version"]), { stdout: "pipe" }); // refused
Bun.spawn([process.execPath, "--preload", "./p.ts", cliEntry]); // refused
Bun.spawn([binary, "version"], { ...(flag ? {} : { env: {} }) }); // refused
Bun.spawn([...(flag ? [process.execPath, cliEntry] : [binary]), "start"]); // refused
const program = \`import { runCli } from "../src/cli/index.ts"; await runCli({ argv: ["version"] });\`;
Bun.spawn([process.execPath, "--eval", program]); // refused
Bun.spawn([process.execPath, "-e", "console.log(process.version)"]);
await runWrapped([binary, "version"]);
await runAnything(["tar", "-czf", "out.tgz", "."]);
Bun.spawn([process.execPath, cliEntry, "version"], { env: { ...process.env } });
Bun.spawn({ cmd: [binary, "version"], env: process.env });
Bun.spawn(["tar", "-czf", "out.tgz", "."]);
Bun.spawn([process.execPath, "build", cliEntry]);
Bun.spawn([process.execPath, "./build.ts", "--outfile", resolve(import.meta.dirname, "lando")]);
let tarArgv = ["tar", "-czf"];
tarArgv = [...tarArgv, "out.tgz"];
Bun.spawn(tarArgv);
let options = { env: { ...process.env } };
options = { ...options, stdout: "pipe" };
Bun.spawn([process.execPath, cliEntry, "version"], options);
`,
  "scripts/runner.ts": `Bun.spawn([process.execPath, "core/bin/lando.ts", "version"]);
`,
} as const;

const refusedLines = (): ReadonlyArray<string> =>
  Object.entries(fixtures).flatMap(([file, text]) =>
    text.split("\n").flatMap((line, index) => (line.endsWith("// refused") ? [`${file}:${index + 1}`] : [])),
  );

describe("cli-spawn-env boundary rule", () => {
  test("refuses exactly the Lando CLI launches that can omit env, wherever the argv comes from", async () => {
    // Given test trees that launch the CLI through constants, imports, helpers, and wrappers.
    const root = await mkdtemp(join(tmpdir(), "lando-cli-spawn-env-"));
    try {
      for (const [file, text] of Object.entries(fixtures)) {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), text);
      }

      // When
      const result = (await runRuleSet([cliSpawnEnvRule], root)).get(cliSpawnEnvRule.id);

      // Then
      expect(result?.violations.map((violation) => `${violation.file}:${violation.line}`).sort()).toEqual(
        refusedLines().toSorted(),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
