import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { landofileSourceDigest } from "@lando/landofile/source-file";
import { Effect } from "effect";
import { deriveAppCommandToolingFingerprint } from "../../src/cache/command-index-derive.ts";
import {
  readAppCommandCacheForCwdDetailed,
  readFreshAppCommandCacheForCwd,
  writeAppCommandCacheStrict,
} from "../../src/cache/command-index-writer.ts";
import { appToolingCompilationCachePath } from "../../src/cache/paths.ts";

const withTempCacheRoot = async <T>(run: (cacheRoot: string) => Promise<T>): Promise<T> => {
  const cacheRoot = await mkdtemp(join(tmpdir(), "lando-app-command-alias-cache-"));
  try {
    return await run(cacheRoot);
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
};

const makeAppRoot = async (cacheRoot: string, name: string): Promise<string> => {
  const appRoot = join(cacheRoot, name);
  await mkdir(appRoot, { recursive: true });
  await writeFile(join(appRoot, ".lando.yml"), `name: ${name}\n`);
  return appRoot;
};

describe("writeAppCommandCacheStrict command alias policy", () => {
  test("invalidates cached aliases when a referenced file changes", async () => {
    await withTempCacheRoot(async (cacheRoot) => {
      // Given
      const appRoot = await makeAppRoot(cacheRoot, "referenced-alias-app");
      const targetPath = join(appRoot, "alias-target.txt");
      const initialTarget = "app:known";
      await writeFile(targetPath, initialTarget);
      const targetStats = await stat(targetPath);
      const landofile = { name: "referenced-alias-app", commandAliases: { custom: { hi: initialTarget } } };
      const provenance = fixtureProvenance({
        referencedFiles: [
          {
            absolutePath: targetPath,
            mtimeMs: targetStats.mtimeMs,
            size: targetStats.size,
            sha256: landofileSourceDigest(new TextEncoder().encode(initialTarget)),
          },
        ],
      });
      await Effect.runPromise(
        writeAppCommandCacheStrict({
          landofile,
          provenance,
          entries: [
            {
              id: "app:known",
              summary: "Known task",
              _tag: "Ready",
              sourceKind: "tooling",
              visibility: "public",
              input: emptyToolingInput,
            },
          ],
          cwd: appRoot,
          cacheRoot,
        }),
      );
      expect(
        await Effect.runPromise(readFreshAppCommandCacheForCwd({ cwd: appRoot, cacheRoot })),
      ).not.toBeNull();

      // When
      await writeFile(targetPath, "app:other");

      // Then
      expect(await Effect.runPromise(readFreshAppCommandCacheForCwd({ cwd: appRoot, cacheRoot }))).toBeNull();
    });
  });

  test("persists the app policy as composed, leaving absent fields absent", async () => {
    await withTempCacheRoot(async (cacheRoot) => {
      // Given
      const appRoot = await makeAppRoot(cacheRoot, "alias-app");
      const landofile = {
        name: "alias-app",
        commandAliases: {
          disabled: ["list", "list"],
          custom: { zed: "app:known", hi: "app:known" },
        },
      };

      // When
      await Effect.runPromise(
        writeAppCommandCacheStrict({
          landofile,
          entries: [
            {
              id: "app:known",
              summary: "Known task",
              _tag: "Ready",
              sourceKind: "tooling",
              visibility: "public",
              input: emptyToolingInput,
            },
          ],
          cwd: appRoot,
          cacheRoot,
        }),
      );
      const payload = await Effect.runPromise(readFreshAppCommandCacheForCwd({ cwd: appRoot, cacheRoot }));

      // Then
      // Absent `enabled` must stay absent so a global `enabled: false` still applies beneath it.
      expect(payload?.aliasPolicy).toEqual({
        disabled: ["list", "list"],
        custom: { zed: "app:known", hi: "app:known" },
      });
    });
  });

  test("refreshes alias policy when reusing an otherwise fresh command cache", async () => {
    await withTempCacheRoot(async (cacheRoot) => {
      // Given
      const appRoot = await makeAppRoot(cacheRoot, "alias-reuse-app");
      const landofile = {
        name: "alias-reuse-app",
        commandAliases: { enabled: false, custom: { hi: "app:known" } },
      };
      const entries = [
        {
          id: "app:known",
          summary: "Known task",
          _tag: "Ready",
          sourceKind: "tooling",
          visibility: "public",
          input: emptyToolingInput,
        },
      ] as const;
      await Effect.runPromise(
        writeAppCommandCacheStrict({ landofile, entries, cwd: appRoot, cacheRoot, now: () => 41 }),
      );
      await rm(appToolingCompilationCachePath(cacheRoot, appRoot));

      // When
      await Effect.runPromise(
        writeAppCommandCacheStrict({ landofile, entries, cwd: appRoot, cacheRoot, now: () => 99 }),
      );
      const payload = await Effect.runPromise(readFreshAppCommandCacheForCwd({ cwd: appRoot, cacheRoot }));

      // Then
      expect(payload?.generatedAtMs).toBe(41);
      expect(payload?.aliasPolicy).toEqual({ enabled: false, custom: { hi: "app:known" } });
    });
  });

  test("includes command aliases in the semantic tooling fingerprint", () => {
    // Given
    const base = { name: "alias-fingerprint" };

    // When
    const withoutAliases = deriveAppCommandToolingFingerprint(base, undefined);
    const withAliases = deriveAppCommandToolingFingerprint(
      {
        ...base,
        commandAliases: { custom: { hi: "app:known" } },
      },
      undefined,
    );

    // Then
    expect(withAliases).not.toBe(withoutAliases);
  });

  test("a stale index still reports the alias policy it recorded", async () => {
    await withTempCacheRoot(async (cacheRoot) => {
      // Given an index written under a policy that remaps version
      const appRoot = await makeAppRoot(cacheRoot, "stale-alias-app");
      const commandAliases = { custom: { version: "app:known" } };
      await Effect.runPromise(
        writeAppCommandCacheStrict({
          landofile: { name: "stale-alias-app", commandAliases },
          entries: [],
          cwd: appRoot,
          cacheRoot,
        }),
      );

      // When the Landofile changes, so the index goes stale
      await writeFile(join(appRoot, ".lando.yml"), "name: stale-alias-app\nbroken: [\n");
      const receipt = await Effect.runPromise(readAppCommandCacheForCwdDetailed({ cwd: appRoot, cacheRoot }));

      // Then routing can still see what the last index did to the alias
      expect(receipt).toMatchObject({ status: "stale", staleReason: "source", aliasPolicy: commandAliases });
    });
  });

  test("omits alias policy when the Landofile has no commandAliases section", async () => {
    await withTempCacheRoot(async (cacheRoot) => {
      // Given
      const appRoot = await makeAppRoot(cacheRoot, "no-alias-app");

      // When
      await Effect.runPromise(
        writeAppCommandCacheStrict({
          landofile: { name: "no-alias-app" },
          entries: [],
          cwd: appRoot,
          cacheRoot,
        }),
      );
      const payload = await Effect.runPromise(readFreshAppCommandCacheForCwd({ cwd: appRoot, cacheRoot }));

      // Then
      expect(payload).not.toHaveProperty("aliasPolicy");
    });
  });
});

import { normalizeToolingInput as fixtureToolingInput } from "@lando/landofile/tooling-input-normalize";
import { Result as FixtureResult } from "effect";
import { fixtureProvenance } from "../provenance-support.ts";

const emptyToolingInput = FixtureResult.getOrThrowWith(fixtureToolingInput("fixture", {}), (error) => error);
