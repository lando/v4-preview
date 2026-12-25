import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { ConfigLintResult } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { mountCandidateFiles } from "../src/candidate-root.ts";
import { lintLandofileSnapshot } from "../src/lint.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore, seedGitSourceEntry } from "./support.ts";

let cache = "";
beforeEach(async () => {
  cache = await mkdtemp(join(tmpdir(), "lando-lint-candidate-"));
});
afterEach(async () => {
  await rm(cache, { recursive: true, force: true });
});

const encoder = new TextEncoder();
const inputs = (fetches: string[] = []) => {
  const fetch = async (request: unknown): Promise<never> => {
    fetches.push(JSON.stringify(request));
    throw new Error("candidate lint fetched a remote source");
  };
  return {
    ports: makeTestLandofilePorts(cache, cache, { git: { fetch }, archive: { fetch } }),
    stateStore: makeTestLandofileStateStore(cache),
    templates: { modules: [] },
  };
};

/** Lint `content` as the canonical Landofile at `appRoot`, which a test may point at a real directory. */
const lintAt = (appRoot: string, content: string, fetches?: string[]) =>
  Effect.runPromise(
    lintLandofileSnapshot(
      { candidate: { appRoot, targetFile: join(appRoot, ".lando.yml"), content } },
      inputs(fetches),
    ),
  ).then(({ result }) => result);

const lintMounted = (content: string, files: Record<string, string>, fetches?: string[]) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* mountCandidateFiles(
          new Map(Object.entries(files).map(([path, text]) => [path, encoder.encode(text)])),
        );
        const result = yield* Effect.promise(() => lintAt(root, content, fetches));
        return { root, result, rootExists: existsSync(root) };
      }),
    ),
  );

test("a candidate is linted alone: the Landofile layers already at its root are never read", async () => {
  await writeFile(join(cache, ".lando.yml"), "services:\n  bad: [\n");
  await writeFile(join(cache, ".lando.local.yml"), "services:\n  web:\n    init: wrong\n");

  const result = await lintAt(cache, "name: demo\n");

  expect(result).toMatchObject({ app: "demo", valid: true, violations: [] });
});

test("includes read mounted candidate files keyed with the host separator", async () => {
  const { root, result } = await lintMounted("name: demo\nincludes:\n  - ./lando/extra.yml\n", {
    [join("lando", "extra.yml")]: "services:\n  web:\n    init: wrong\n",
  });

  expect(result.violations).toEqual([
    expect.objectContaining({
      path: ["services", "web", "init"],
      source: {
        file: join(root, "lando", "extra.yml"),
        layer: "canonical",
        path: ["services", "web", "init"],
      },
    }),
  ]);
});

test.skipIf(sep !== "/")("a POSIX filename containing a backslash stays its own file", async () => {
  const { result } = await lintMounted("name: demo\nincludes:\n  - ./lando/extra.yml\n", {
    "lando/extra.yml": "services:\n  web:\n    init: true\n",
    "lando\\extra.yml": "services:\n  web:\n    init: wrong\n",
  });

  expect(result).toMatchObject({ valid: true, violations: [] });
});

test("an uncached remote include is reported as unavailable, without a fetch or a write", async () => {
  const fetches: string[] = [];

  const { root, result, rootExists } = await lintMounted(
    "name: demo\nincludes:\n  - github:acme/fragments/postgres.yml\n",
    {},
    fetches,
  );

  expect(result.violations).toEqual([]);
  expect(result.skipped).toEqual([
    {
      stage: "effective",
      reason: "unavailable",
      path: ["includes", 0],
      source: { file: join(root, ".lando.yml"), layer: "canonical", path: ["includes", 0] },
      message:
        "Include github:acme/fragments/postgres.yml is not in the include cache and was not fetched, so checks that need its content did not run.",
    },
  ]);
  expect(fetches).toEqual([]);
  expect(rootExists).toBe(false);
});

const fragment = "services:\n  db:\n    init: wrong\n";
const checksum = new Bun.CryptoHasher("sha256").update(fragment).digest("hex");
const commit = "a".repeat(40);
const lockfile = `includes:\n  - source: github:acme/fragments/postgres.yml\n    resolved: ${commit}\n    checksum: ${checksum}\n`;
const remote = "name: demo\nincludes:\n  - github:acme/fragments/postgres.yml\n";

test("a shipped lockfile pins a remote include the cache holds, without a fetch", async () => {
  await seedGitSourceEntry(cache, commit, { "postgres.yml": fragment });
  const fetches: string[] = [];

  const { result } = await lintMounted(remote, { ".lando.lock.yml": lockfile }, fetches);

  expect(result.violations).toEqual([
    expect.objectContaining({ rule: "landofile.validation", path: ["services", "db", "init"] }),
  ]);
  expect(result.skipped?.map(({ reason }) => reason)).not.toContain("unavailable");
  expect(fetches).toEqual([]);
});

test("a corrupt shipped lockfile is reported, not read as an uncached include", async () => {
  const { result } = await lintMounted(remote, { ".lando.lock.yml": "includes:\n  - nonsense\n" });

  expect(result.violations).toContainEqual(
    expect.objectContaining({ rule: "landofile.load", reason: "LandofileParseError" }),
  );
  expect(result.skipped?.map(({ reason }) => reason)).not.toContain("unavailable");
});

test("a user include is outside the candidate: it is unavailable and never read", async () => {
  await writeFile(join(cache, "profile.yml"), "services:\n  web:\n    init: wrong\n");

  const { root, result } = await lintMounted("name: demo\nincludes:\n  - user:profile.yml\n", {});

  expect(result.violations).toEqual([]);
  expect(result.skipped).toEqual([
    {
      stage: "effective",
      reason: "unavailable",
      path: ["includes", 0],
      source: { file: join(root, ".lando.yml"), layer: "canonical", path: ["includes", 0] },
      message:
        "Include user:profile.yml is outside the candidate and was not read, so checks that need its content did not run.",
    },
  ]);
});

test("a nested uncached include keeps its authored coordinate and no effective path", async () => {
  const { root, result } = await lintMounted("name: demo\nincludes:\n  - ./frag.yml\n", {
    "frag.yml": "includes:\n  - github:acme/fragments/postgres.yml\n",
  });

  expect(result.skipped).toEqual([
    expect.objectContaining({
      reason: "unavailable",
      source: { file: join(root, "frag.yml"), layer: "canonical", path: ["includes", 0] },
    }),
  ]);
  expect(result.skipped?.[0]).not.toHaveProperty("path");
});

test("uncached includes past the skip bound collapse into one counted entry", async () => {
  const includes = Array.from({ length: 102 }, (_, index) => `  - github:acme/fragments${index}/x.yml`);

  const { result } = await lintMounted(`name: demo\nincludes:\n${includes.join("\n")}\n`, {});

  expect(result.violations).toEqual([]);
  expect(result.skipped).toHaveLength(100);
  expect(result.skipped?.at(-1)).toMatchObject({ message: "3 more entries were unavailable." });
  expect(Schema.is(ConfigLintResult)(result)).toBe(true);
});

test("a read-only lint skips an uncached include, and an ordinary lint reports the failed fetch", async () => {
  await writeFile(join(cache, ".lando.yml"), remote);
  const fetches: string[] = [];
  const lint = (readOnly: boolean) =>
    Effect.runPromise(lintLandofileSnapshot({ cwd: cache }, { ...inputs(fetches), readOnly }));

  const { result: skipped } = await lint(true);
  expect(fetches).toEqual([]);
  expect(skipped.violations).toEqual([]);
  expect(skipped.skipped).toMatchObject([{ reason: "unavailable", path: ["includes", 0] }]);

  const { result: failed } = await lint(false);
  expect(failed.violations).toContainEqual(
    expect.objectContaining({ rule: "landofile.load", reason: "LandofileIncludeError" }),
  );
});
