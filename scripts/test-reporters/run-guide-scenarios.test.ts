import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  LIVE_OUTPUT_ENV,
  drainStream,
  expandGuideSelection,
  guideScenarioTestArgs,
  isSmokeE2eScenario,
  liveOutputEnabled,
} from "./run-guide-scenarios.ts";

test("guide scenarios use CPU-sized isolated workers and preserve a caller's test concurrency", () => {
  expect(guideScenarioTestArgs(["generated.test.ts"], {}, 4)).toEqual([
    "generated.test.ts",
    "--max-concurrency=1",
    "--parallel=4",
  ]);
  expect(guideScenarioTestArgs(["generated.test.ts", "--max-concurrency=2"], {}, 4)).toEqual([
    "generated.test.ts",
    "--max-concurrency=2",
    "--parallel=4",
  ]);
  expect(guideScenarioTestArgs(["generated.test.ts", "--max-concurrency", "3"], {}, 4)).toEqual([
    "generated.test.ts",
    "--max-concurrency",
    "3",
    "--parallel=4",
  ]);
});

test.each([1, 2, 8, 24])("guide worker count is bounded by available CPUs (%s) and eight workers", (cpus) => {
  expect(guideScenarioTestArgs([], {}, cpus)).toContain(`--parallel=${Math.min(8, cpus)}`);
});

test("guide scenarios preserve an explicit worker count", () => {
  expect(guideScenarioTestArgs(["--parallel=2"], {}, 4)).toEqual(["--parallel=2", "--max-concurrency=1"]);
});

test.each([
  { args: [], env: { LANDO_GUIDE_E2E: "1" } },
  { args: ["--test-name-pattern=@smoke.*\\[e2e\\]"], env: {} },
  { args: ["--test-name-pattern", "\\[e2e\\]"], env: {} },
  { args: ["-t", "[e2e]"], env: {} },
])("e2e guide runs force one worker and one test even with caller overrides: %j", ({ args, env }) => {
  const result = guideScenarioTestArgs([...args, "--parallel=8", "--max-concurrency=3"], env, 4);
  expect(result.slice(-2)).toEqual(["--parallel=1", "--max-concurrency=1"]);
});

test("live output is enabled only by LANDO_GUIDE_SCENARIO_LIVE_OUTPUT=1", () => {
  expect(LIVE_OUTPUT_ENV).toBe("LANDO_GUIDE_SCENARIO_LIVE_OUTPUT");
  expect(liveOutputEnabled({})).toBe(false);
  expect(liveOutputEnabled({ [LIVE_OUTPUT_ENV]: "" })).toBe(false);
  expect(liveOutputEnabled({ [LIVE_OUTPUT_ENV]: "true" })).toBe(false);
  expect(liveOutputEnabled({ [LIVE_OUTPUT_ENV]: "1" })).toBe(true);
});

test("drainStream tees every chunk as it arrives and returns the full decoded text", async () => {
  // Given: 14 UTF-8 bytes, with é split between the first two chunks.
  const bytes = new TextEncoder().encode("héllo\nwörld\n");
  const chunks = [bytes.slice(0, 2), bytes.slice(2, 7), bytes.slice(7)];
  const source = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
  const seen: number[] = [];
  // When: draining with a tee, then without one.
  const text = await drainStream(source(), (chunk: Uint8Array) => {
    seen.push(chunk.byteLength);
  });
  const buffered = await drainStream(source(), null);
  // Then: chunk order and decoded bytes are preserved in both modes.
  expect(text).toBe("héllo\nwörld\n");
  expect(seen).toEqual([2, 5, 7]);
  expect(buffered).toBe("héllo\nwörld\n");
});

const header = (tags: string, layer: string): string =>
  `// @generated\n// @source: docs/guides/x.mdx:1\n// @scenario: s\n// @variant:\n// @tags: ${tags}\n${layer}\n`;

test.each([
  { tags: "docs,node,@smoke", layer: "// @layer: e2e", smokeE2e: true },
  { tags: "@smoke", layer: "// @layer: e2e", smokeE2e: true },
  { tags: "docs,node", layer: "// @layer: e2e", smokeE2e: false },
  { tags: "docs,@smoke-later", layer: "// @layer: e2e", smokeE2e: false },
  { tags: "docs,@smoke", layer: "", smokeE2e: false },
])("only @smoke scenarios on the e2e layer are smoke e2e: %j", ({ tags, layer, smokeE2e }) => {
  expect(isSmokeE2eScenario(header(tags, layer))).toBe(smokeE2e);
});

test("--smoke-e2e expands to the sorted smoke e2e files and keeps the caller's other arguments", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-smoke-e2e-"));
  try {
    const files = {
      "test/scenarios/generated/guides/node/dev-engines.test.ts": header("docs,@smoke", "// @layer: e2e"),
      "test/scenarios/generated/guides/adminer/browse.test.ts": header("@smoke", "// @layer: e2e"),
      "test/scenarios/generated/guides/adminer/plan.test.ts": header("@smoke", ""),
      "test/scenarios/generated/guides/node/full.test.ts": header("docs", "// @layer: e2e"),
    };
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), source);
    }

    expect(await expandGuideSelection(["--smoke-e2e", "--shard=1/1"], root)).toEqual([
      "./test/scenarios/generated/guides/adminer/browse.test.ts",
      "./test/scenarios/generated/guides/node/dev-engines.test.ts",
      "--test-name-pattern=@smoke.*\\[e2e\\]",
      "--shard=1/1",
    ]);
    expect(await expandGuideSelection(["generated.test.ts"], root)).toEqual(["generated.test.ts"]);
    await expect(expandGuideSelection(["--smoke-e2e", "--shard=1/3"], root)).rejects.toThrow(
      "found 2 @smoke [e2e] scenarios for 3 shards",
    );
    await rm(join(root, "test/scenarios/generated/guides/adminer/browse.test.ts"));
    await rm(join(root, "test/scenarios/generated/guides/node/dev-engines.test.ts"));
    await expect(expandGuideSelection(["--smoke-e2e"], root)).rejects.toThrow(
      "found no @smoke [e2e] scenarios",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("--non-live keeps the full generated inventory except files with an explicit E2E header", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-non-live-"));
  try {
    const directory = "test/scenarios/generated/guides/example";
    await mkdir(join(root, directory), { recursive: true });
    const retained = {
      missing: header("docs", ""),
      unknown: header("docs", "// @layer: future\n"),
      malformed: header("docs", "// @layer:e2e\n"),
      ambiguous: header("docs", "// @layer: e2e\n// @layer: future\n"),
      truncated: header("docs", `// @layer: e2e\n// @note: ${"a".repeat(2048)}\n`),
      bodyOnly: `${header("docs", "")}// @layer: e2e\n`,
      linuxOnly: header("docs", "// @platforms: linux\n"),
    };
    const excluded = {
      e2e: header("docs", "// @layer: e2e\n"),
      smoke: header("docs,@smoke", "// @layer: e2e\n").replaceAll("\n", "\r\n"),
    };
    const pathFor = (name: string) => `./${directory}/${name}.test.ts`;
    for (const [name, source] of Object.entries({ ...retained, ...excluded })) {
      await writeFile(join(root, pathFor(name)), source);
    }

    const before = Array.from(new Bun.Glob(`${directory}/**/*.test.ts`).scanSync({ cwd: root }))
      .map((path) => `./${path}`)
      .sort();
    const after = await expandGuideSelection(["--non-live"], root, {});
    expect(after).toEqual(Object.keys(retained).map(pathFor).sort());
    expect([...after, ...Object.keys(excluded).map(pathFor)].sort()).toEqual(before);
    await expect(expandGuideSelection(["--non-live", "--smoke-e2e"], root, {})).rejects.toThrow("used alone");
    await expect(expandGuideSelection(["--non-live"], root, { LANDO_GUIDE_E2E: "1" })).rejects.toThrow(
      "without LANDO_GUIDE_E2E=1",
    );
    for (const file of after) await rm(join(root, file));
    await expect(expandGuideSelection(["--non-live"], root, {})).rejects.toThrow(
      "found no non-live scenarios",
    );
    await expect(expandGuideSelection(["--non-live"], join(root, "absent"), {})).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the two CI smoke shards partition the eligible files with only the measured swap", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-smoke-shards-"));
  const prefix = "./test/scenarios/generated/guides/";
  const adminer = "adminer/browse.test.ts";
  const compose = "compose-service-block/paste-compose-service.test.ts";
  const statamic = "statamic-workflow/statamic-site.test.ts";
  const storage = "storage/reset.test.ts";
  try {
    for (const path of [storage, compose, adminer, statamic]) {
      const file = join(root, prefix, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, header("docs,@smoke", "// @layer: e2e"));
    }
    const excluded = join(root, prefix, "statamic-workflow/non-smoke.test.ts");
    await writeFile(excluded, header("docs", "// @layer: e2e"));

    for (const [shard, paths] of [
      [1, [adminer, compose]],
      [2, [statamic, storage]],
    ] as const) {
      expect(await expandGuideSelection(["--smoke-e2e", `--shard=${shard}/2`, "--bail"], root)).toEqual([
        ...paths.map((path) => prefix + path),
        "--test-name-pattern=@smoke.*\\[e2e\\]",
        "--bail",
      ]);
    }
    await expect(expandGuideSelection(["--smoke-e2e", "--shard=1/2", "--shard=2/2"], root)).rejects.toThrow(
      "Pass only one --shard",
    );

    await rm(join(root, prefix, storage));
    const extra = "node-a/ordinary.test.ts";
    await mkdir(dirname(join(root, prefix, extra)), { recursive: true });
    await writeFile(join(root, prefix, extra), header("@smoke", "// @layer: e2e"));
    expect(await expandGuideSelection(["--smoke-e2e", "--shard=1/2"], root)).toEqual([
      prefix + adminer,
      prefix + compose,
      prefix + extra,
      "--test-name-pattern=@smoke.*\\[e2e\\]",
    ]);
    expect(await expandGuideSelection(["--smoke-e2e", "--shard=2/2"], root)).toEqual([
      prefix + statamic,
      "--test-name-pattern=@smoke.*\\[e2e\\]",
    ]);

    await rm(join(root, prefix, statamic));
    await expect(expandGuideSelection(["--smoke-e2e", "--shard=1/2"], root)).rejects.toThrow(
      `Pinned scenarios missing from the @smoke [e2e] inventory: ${prefix + statamic}.`,
    );
    await writeFile(join(root, prefix, statamic), header("@smoke", "// @layer: e2e"));
    await writeFile(join(root, prefix, compose), header("docs", "// @layer: e2e"));
    await expect(expandGuideSelection(["--smoke-e2e", "--shard=2/2"], root)).rejects.toThrow(
      `Pinned scenarios missing from the @smoke [e2e] inventory: ${prefix + compose}.`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
