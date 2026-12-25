import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { relative, resolve, sep } from "node:path";
import ts from "@typescript/typescript6";

const repoRoot = resolve(import.meta.dirname, "../../..");

describe("root typecheck coverage", () => {
  test("the referenced case project includes docs and shallow recipe companions only", async () => {
    const project = "tsconfig.guide-cases.json";
    const root = await mkdtemp(resolve(tmpdir(), "guide-types-"));
    try {
      for (const config of ["tsconfig.base.json", "tsconfig.test.json", project])
        await Bun.write(resolve(root, config), Bun.file(resolve(repoRoot, config)));
      const docs = "docs/guides/config/version.cases.ts";
      const recipe = "recipes/sample/README.cases.ts";
      for (const file of [docs, recipe, "docs/guides/other.ts", "recipes/sample/nested/README.cases.ts"])
        await Bun.write(resolve(root, file), "export const value: number = 1;");
      const config = ts.readConfigFile(resolve(root, project), ts.sys.readFile);
      const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
      expect(parsed.fileNames.filter((file) => !file.endsWith(".d.ts")).sort()).toEqual(
        [docs, recipe].map((file) => resolve(root, file).split(sep).join("/")),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("every tracked TypeScript file outside docs belongs to a project reachable from the root", () => {
    // Given: tracked TypeScript files and the project-reference graph `typecheck` and `typecheck:tsc` build.
    const tracked = Bun.spawnSync({
      cmd: ["git", "ls-files", "-z", "--", "*.ts", "*.tsx", "*.mts", "*.cts"],
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (tracked.exitCode !== 0) {
      throw new Error(`git ls-files failed: ${tracked.stderr.toString().trim()}`);
    }
    const rootConfig = resolve(repoRoot, "tsconfig.json");
    const configs = new Set([rootConfig]);
    const covered = new Set<string>();
    const host: ts.ParseConfigFileHost = {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      },
    };

    // When: TypeScript resolves every reachable project's inputs and references.
    for (const configPath of configs) {
      const parsed = ts.getParsedCommandLineOfConfigFile(configPath, undefined, host);
      if (parsed === undefined) throw new Error(`Unable to parse ${configPath}`);
      const errors = parsed.errors.filter(
        (diagnostic) => !(configPath === rootConfig && diagnostic.code === 18003),
      );
      if (errors.length > 0) {
        throw new Error(
          `${configPath}:\n${errors
            .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))
            .join("\n")}`,
        );
      }
      for (const fileName of parsed.fileNames) {
        covered.add(relative(repoRoot, resolve(fileName)).split(sep).join("/"));
      }
      for (const reference of parsed.projectReferences ?? []) {
        configs.add(resolve(ts.resolveProjectReferencePath(reference)));
      }
    }
    expect(configs.has(resolve(repoRoot, "tsconfig.guide-cases.json"))).toBe(true);
    const uncovered = tracked.stdout
      .toString()
      .split("\0")
      .filter(
        (path) =>
          path.length > 0 &&
          (!path.startsWith("docs/") || (path.startsWith("docs/guides/") && path.endsWith(".cases.ts"))) &&
          !covered.has(path),
      )
      .sort();

    // Then: the root typecheck graph covers every tracked non-Astro TypeScript file.
    expect(uncovered).toEqual([]);
  });
});
