import { describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import rootManifest from "../../../package.json";

const repoRoot = resolve(import.meta.dirname, "../../..");

describe("aggregate test tsconfig graph", () => {
  test("excludes gitignored generated guide scenarios from tsc -b", async () => {
    // Given: the root aggregate test project that `bun run typecheck` references.
    const tsconfig: unknown = await Bun.file(resolve(repoRoot, "tsconfig.test.json")).json();

    // When: its include/exclude lists are inspected.
    // Then: generated guide tests stay out of the composite program after codegen.
    expect(tsconfig).toMatchObject({
      files: ["./test/bun-test-globals.d.ts"],
      include: expect.arrayContaining(["./test/**/*.ts"]),
      exclude: expect.arrayContaining(["./test/scenarios/generated/**"]),
    });
  });

  test("non-docs test trees inherit the aggregate options without joining its reference graph", async () => {
    const workspaceDirectories = new Set([repoRoot]);
    for (const pattern of rootManifest.workspaces.packages) {
      for await (const manifest of new Bun.Glob(`${pattern}/package.json`).scan({ cwd: repoRoot })) {
        const directory = resolve(repoRoot, dirname(manifest));
        if (directory !== resolve(repoRoot, "docs")) workspaceDirectories.add(directory);
      }
    }
    const solution: { references: ReadonlyArray<{ path: string }> } = await Bun.file(
      resolve(repoRoot, "tsconfig.json"),
    ).json();
    const references = solution.references.map(({ path }) => resolve(repoRoot, path));
    for (const directory of workspaceDirectories) {
      const testDirectory = resolve(directory, "test");
      const exists = await stat(testDirectory).then(
        (entry) => entry.isDirectory(),
        (error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
          throw error;
        },
      );
      if (!exists) continue;
      const configPath = resolve(testDirectory, "tsconfig.json");
      const config = Bun.file(configPath);
      expect(await config.exists(), relative(repoRoot, configPath)).toBe(true);
      expect(await config.json(), relative(repoRoot, configPath)).toEqual({
        extends: relative(testDirectory, resolve(repoRoot, "tsconfig.test.json")).replaceAll("\\", "/"),
        include: ["./**/*.ts"],
      });
      expect(references).not.toContain(testDirectory);
      expect(references).not.toContain(configPath);
    }
  });
});
