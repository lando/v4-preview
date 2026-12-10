import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as Schema from "effect/Schema";

import { renderCiWorkflow } from "../build-ci-workflow.ts";
import { GUIDE_E2E_TIMINGS_FILE, parseTestTimings } from "../test-timing-data.ts";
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

    expect(await expandGuideSelection(["--smoke-e2e", "--bail"], root)).toEqual([
      "./test/scenarios/generated/guides/adminer/browse.test.ts",
      "./test/scenarios/generated/guides/node/dev-engines.test.ts",
      "--test-name-pattern=@smoke.*\\[e2e\\]",
      "--bail",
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

test("--non-live hands Bun one validated --shard after the non-live files and refuses a leg with no files", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-non-live-shard-"));
  try {
    const directory = "test/scenarios/generated/guides/example";
    await mkdir(join(root, directory), { recursive: true });
    for (const name of ["a", "b"])
      await writeFile(join(root, directory, `${name}.test.ts`), header("docs", ""));
    await writeFile(join(root, directory, "live.test.ts"), header("docs", "// @layer: e2e\n"));
    const files = [`./${directory}/a.test.ts`, `./${directory}/b.test.ts`];

    expect(await expandGuideSelection(["--non-live", "--shard=2/2"], root, {})).toEqual([
      ...files,
      "--shard=2/2",
    ]);
    await expect(expandGuideSelection(["--non-live", "--shard=1/3"], root, {})).rejects.toThrow(
      "found 2 non-live scenarios for 3 shards",
    );
    await expect(expandGuideSelection(["--non-live", "--shard=3/2"], root, {})).rejects.toThrow(
      "--shard=<i>/<n>",
    );
    await expect(
      expandGuideSelection(["--non-live", "--shard=1/2", "--shard=2/2"], root, {}),
    ).rejects.toThrow("Pass only one --shard");
    await expect(expandGuideSelection(["--non-live", "--shard=1/2", "--bail"], root, {})).rejects.toThrow(
      "used alone",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const timingsFile = (files: Readonly<Record<string, number>>): string =>
  `${JSON.stringify({ version: 1, files }, null, 2)}\n`;

test("the CI smoke shards split the eligible files by recorded duration and keep co-located files together", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-smoke-shards-"));
  const guides = "test/scenarios/generated/guides/";
  const heavy = `${guides}drupal-cms/reader-path.test.ts`;
  const adminer = `${guides}adminer/browse.test.ts`;
  const node = `${guides}node/serve.test.ts`;
  const laravel = `${guides}laravel-testing/laravel-tests.test.ts`;
  const statamic = `${guides}statamic-workflow/statamic-site.test.ts`;
  const untimed = `${guides}new/untimed.test.ts`;
  const shard = async (spec: string) =>
    (await expandGuideSelection(["--smoke-e2e", spec, "--bail"], root)).filter((arg) => arg.startsWith("./"));
  try {
    for (const path of [heavy, adminer, node, laravel, statamic, untimed]) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), header("docs,@smoke", "// @layer: e2e"));
    }
    await writeFile(join(root, guides, "new/non-smoke.test.ts"), header("docs", "// @layer: e2e"));
    // Laravel and Statamic plan as one 110 s unit; the untimed file weighs the 110 s median.
    await writeFile(
      join(root, ".guide-e2e-timings.json"),
      timingsFile({
        [heavy]: 300_000,
        [adminer]: 100_000,
        [node]: 100_000,
        [laravel]: 60_000,
        [statamic]: 50_000,
      }),
    );

    expect(await expandGuideSelection(["--smoke-e2e", "--shard=1/2", "--bail"], root)).toEqual([
      `./${heavy}`,
      `./${node}`,
      "--test-name-pattern=@smoke.*\\[e2e\\]",
      "--bail",
    ]);
    expect(await shard("--shard=2/2")).toEqual(
      [adminer, laravel, untimed, statamic].map((path) => `./${path}`).sort(),
    );
    expect(
      [
        ...(await shard("--shard=1/3")),
        ...(await shard("--shard=2/3")),
        ...(await shard("--shard=3/3")),
      ].sort(),
    ).toEqual([heavy, adminer, node, laravel, statamic, untimed].map((path) => `./${path}`).sort());

    await expect(expandGuideSelection(["--smoke-e2e", "--shard=1/2", "--shard=2/2"], root)).rejects.toThrow(
      "Pass only one --shard",
    );
    await expect(expandGuideSelection(["--smoke-e2e", "--shard=3/2"], root)).rejects.toThrow(
      "--shard=<i>/<n>",
    );
    await expect(expandGuideSelection(["--smoke-e2e", "--shard=1/7"], root)).rejects.toThrow(
      "found 6 @smoke [e2e] scenarios for 7 shards",
    );

    await writeFile(join(root, statamic), header("docs", "// @layer: e2e"));
    await expect(expandGuideSelection(["--smoke-e2e", "--shard=1/2"], root)).rejects.toThrow(
      `Timed scenarios missing from the @smoke [e2e] inventory: ${statamic}.`,
    );
    await writeFile(
      join(root, ".guide-e2e-timings.json"),
      timingsFile({ [heavy]: 300_000, [adminer]: 100_000, [node]: 100_000, [laravel]: 60_000 }),
    );
    await expect(expandGuideSelection(["--smoke-e2e", "--shard=2/2"], root)).rejects.toThrow(
      `Co-located scenarios missing from the @smoke [e2e] inventory: ${statamic}.`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an untimed member of a co-located group weighs the median, not zero", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-smoke-colocated-"));
  const guides = "test/scenarios/generated/guides/";
  const heavy = `${guides}drupal-cms/reader-path.test.ts`;
  const adminer = `${guides}adminer/browse.test.ts`;
  const node = `${guides}node/serve.test.ts`;
  const laravel = `${guides}laravel-testing/laravel-tests.test.ts`;
  const statamic = `${guides}statamic-workflow/statamic-site.test.ts`;
  const shard = async (spec: string) =>
    (await expandGuideSelection(["--smoke-e2e", spec], root)).filter((arg) => arg.startsWith("./"));
  try {
    for (const path of [heavy, adminer, node, laravel, statamic]) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), header("docs,@smoke", "// @layer: e2e"));
    }
    // Statamic has no recording, so the group weighs 60 s plus the 100 s median: 160 s.
    await writeFile(
      join(root, ".guide-e2e-timings.json"),
      timingsFile({ [heavy]: 200_000, [adminer]: 100_000, [node]: 100_000, [laravel]: 60_000 }),
    );

    expect(await shard("--shard=1/2")).toEqual([heavy, node].map((path) => `./${path}`).sort());
    expect(await shard("--shard=2/2")).toEqual(
      [adminer, laravel, statamic].map((path) => `./${path}`).sort(),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the committed timings split the current @smoke [e2e] inventory into balanced CI legs under the job cap", async () => {
  // Outside the scenario step, a leg spends at most 4.5 min provisioning the provider and tearing it down.
  const setupMinutes = 4.5;
  const repoRoot = join(import.meta.dir, "../..");
  const { jobs } = Schema.decodeUnknownSync(
    Schema.Struct({
      jobs: Schema.Struct({
        "guide-e2e-linux-x64-runner": Schema.Struct({
          "timeout-minutes": Schema.Number,
          strategy: Schema.Struct({ matrix: Schema.Struct({ shard: Schema.Array(Schema.Number) }) }),
        }),
      }),
    }),
  )(Bun.YAML.parse(renderCiWorkflow()));
  const job = jobs["guide-e2e-linux-x64-runner"];
  const count = job.strategy.matrix.shard.length;
  const paths = (args: ReadonlyArray<string>) =>
    args.filter((arg) => arg.startsWith("./")).map((arg) => arg.slice(2));
  const inventory = paths(await expandGuideSelection(["--smoke-e2e"], repoRoot));
  const legs = await Promise.all(
    job.strategy.matrix.shard.map(async (index) =>
      paths(await expandGuideSelection(["--smoke-e2e", `--shard=${index}/${count}`], repoRoot)),
    ),
  );
  const timings = parseTestTimings(
    await Bun.file(join(repoRoot, GUIDE_E2E_TIMINGS_FILE)).json(),
    GUIDE_E2E_TIMINGS_FILE,
  );
  const minutes = legs.map(
    (leg) => leg.reduce((total, file) => total + (timings.get(file) ?? 0), 0) / 60_000,
  );

  expect(legs.flat().sort()).toEqual(inventory);
  expect(Math.max(...minutes)).toBeLessThanOrEqual(Math.min(...minutes) * 1.05);
  // Keep a tenth of the cap free for runner variance.
  expect(Math.max(...minutes)).toBeLessThanOrEqual(job["timeout-minutes"] * 0.9 - setupMinutes);
});
