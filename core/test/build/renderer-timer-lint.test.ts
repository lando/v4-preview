import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "../../..");

test("the renderer timer lint rejects qualified timer references only in renderer consumers", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-renderer-timer-lint-"));
  try {
    await mkdir(join(root, "scripts/biome"), { recursive: true });
    await copyFile(join(repoRoot, "biome.jsonc"), join(root, "biome.jsonc"));
    const rule = "scripts/biome/qualified-renderer-timers.grit";
    await copyFile(join(repoRoot, rule), join(root, rule));

    const lint = async (path: string, source: string) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), source);
      const child = Bun.spawn(
        [
          process.execPath,
          "x",
          "--no-install",
          "biome",
          "lint",
          `--config-path=${root}`,
          "--vcs-enabled=false",
          path,
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${join(repoRoot, "node_modules/.bin")}${delimiter}${process.env.PATH ?? ""}`,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { code, output: stdout + stderr };
    };

    const qualified = [
      "globalThis.setTimeout(() => {}, 1);",
      "globalThis['setInterval'](() => {}, 1);",
      "export const timer = globalThis?.setTimeout;",
      'export const repeat = global?.["setInterval"];',
      "export const directRepeat = global.setInterval;",
      'export const optionalTimer = globalThis?.["setTimeout"];',
    ].join("\n");
    for (const file of [
      "renderer/src/fixture.ts",
      "core/src/cli/renderer/fixture.ts",
      "core/src/cli/renderer-fixture.ts",
      "plugins/renderer-example/src/fixture.ts",
    ]) {
      const result = await lint(file, qualified);
      expect(result.code, result.output).not.toBe(0);
      expect(result.output.match(/Use scoped Effect timing or an unreferenced paint timer\./g)).toHaveLength(
        6,
      );
    }
    for (const file of [
      "plugins/renderer-lando/src/paint-timer.ts",
      "core/src/cli/commands/fixture.ts",
      "renderer/test/fixture.ts",
    ]) {
      const result = await lint(file, "export const timer = globalThis.setTimeout;\n");
      expect(result.code, result.output).toBe(0);
    }
    const bare = await lint("renderer/src/bare.ts", "export const timer = setTimeout;\n");
    expect(bare.code, bare.output).not.toBe(0);
    expect(bare.output).toContain("noRestrictedGlobals");
    const imported = await lint("renderer/src/imported.ts", 'export { setInterval } from "node:timers";\n');
    expect(imported.code, imported.output).not.toBe(0);
    expect(imported.output).toContain("noRestrictedImports");
    const allowed = await lint("renderer/src/allowed.ts", "export const clock = globalThis.performance;\n");
    expect(allowed.code, allowed.output).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
