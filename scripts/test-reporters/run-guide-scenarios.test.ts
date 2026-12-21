import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as Schema from "effect/Schema";
import { buildGuideScenarioTests } from "../build-guide-scenarios.ts";
import { selectAffectedGuides } from "../guides/affected-guides.ts";
import { GUIDE_E2E_TIMINGS_FILE, parseTestTimings } from "../test-timing-data.ts";
import {
  INCLUDE_CHANGED_FLAG,
  INCLUDE_DEFERRED_FLAG,
  collectChangedNonSmokeE2eFiles,
} from "./changed-e2e-selection.ts";
import {
  LIVE_OUTPUT_ENV,
  drainStream,
  expandGuideSelection,
  guideScenarioTestArgs,
  isSmokeE2eScenario,
  liveOutputEnabled,
  verifyScheduledGuideReport,
} from "./run-guide-scenarios.ts";

test("scheduled e2e shards cover the generated inventory once while reusing the arm64 browser job", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-scheduled-e2e-"));
  const directory = "test/scenarios/generated/guides";
  const browsers = ["node-cypress", "node-playwright", "desktop"];
  const rest = ["bun-shell-scripts", "node-cypress-extra", "php", "python"];
  const env = { LANDO_GUIDE_E2E: "1" };
  try {
    await writeFile(join(root, GUIDE_E2E_TIMINGS_FILE), JSON.stringify({ version: 1, files: {} }));
    for (const id of [...browsers, ...rest]) {
      const guide = join(root, directory, id);
      await mkdir(guide, { recursive: true });
      await writeFile(join(guide, "live.test.ts"), "// @generated\n// @layer: e2e\n\n");
      await writeFile(join(guide, "scenario.test.ts"), "// @generated\n// @guide: test\n\n");
    }
    const all = await expandGuideSelection(["--scheduled-e2e"], root, env);
    expect(all.filter((arg) => arg.startsWith("./")).sort()).toEqual(
      [...browsers, ...rest].map((id) => `./${directory}/${id}/live.test.ts`).sort(),
    );
    const shards = await Promise.all(
      [1, 2, 3, 4].map((index) =>
        expandGuideSelection(["--scheduled-e2e", "--exclude-browser-e2e", `--shard=${index}/4`], root, env),
      ),
    );
    expect(
      shards
        .flat()
        .filter((arg) => arg.startsWith("./"))
        .sort(),
    ).toEqual(rest.sort().map((id) => `./${directory}/${id}/live.test.ts`));
    await expect(expandGuideSelection(["--scheduled-e2e"], root, {})).rejects.toThrow("LANDO_GUIDE_E2E=1");
    await expect(
      expandGuideSelection(["--scheduled-e2e", "--exclude-browser-e2e", "--shard=1/5"], root, env),
    ).rejects.toThrow("found 4 files for 5 shards");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("nightly arm64 shards and the actual browser job partition the generated e2e inventory", async () => {
  const root = join(import.meta.dir, "../..");
  const workflow = Schema.decodeUnknownSync(
    Schema.Struct({
      jobs: Schema.Struct({
        "browser-guides-e2e-linux-arm64": Schema.Struct({
          steps: Schema.Array(Schema.Struct({ run: Schema.optional(Schema.String) })),
        }),
        "remaining-guide-e2e-linux-arm64": Schema.Struct({
          strategy: Schema.Struct({ matrix: Schema.Struct({ shard: Schema.Array(Schema.Number) }) }),
        }),
      }),
    }),
  )(Bun.YAML.parse(await Bun.file(join(root, ".github/workflows/nightly.yml")).text()));
  const job = workflow.jobs["browser-guides-e2e-linux-arm64"];
  const command = job.steps.find(({ run }) => run?.includes("run-guide-scenarios.ts"))?.run ?? "";
  expect(command).toContain('--test-name-pattern="\\[e2e\\]"');
  const browserDirs = command.match(/test\/scenarios\/generated\/guides\/[a-z0-9-]+/gu) ?? [];
  expect(browserDirs).toHaveLength(3);
  const env = { LANDO_GUIDE_E2E: "1" };
  const files = (args: readonly string[]) =>
    args.filter((arg) => arg.startsWith("./")).map((arg) => arg.slice(2));
  const inventory = files(await expandGuideSelection(["--scheduled-e2e"], root, env));
  const browser = inventory.filter((file) =>
    browserDirs.some((directory) => file.startsWith(`${directory}/`)),
  );
  expect(browserDirs.every((directory) => browser.some((file) => file.startsWith(`${directory}/`)))).toBe(
    true,
  );
  const indices = workflow.jobs["remaining-guide-e2e-linux-arm64"].strategy.matrix.shard;
  const legs = await Promise.all(
    indices.map(async (index) =>
      files(
        await expandGuideSelection(
          ["--scheduled-e2e", "--exclude-browser-e2e", `--shard=${index}/${indices.length}`],
          root,
          env,
        ),
      ),
    ),
  );
  expect(legs.every((leg) => leg.length > 0)).toBe(true);
  expect([...legs.flat(), ...browser].sort()).toEqual([...inventory].sort());
});

test("scheduled guide JUnit distinguishes pass, authored skip, platform skip, and missing evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-scheduled-guide-proof-"));
  const files = [
    "pass.test.ts",
    "authored.test.ts",
    "platform.test.ts",
    "unexpected.test.ts",
    "missing.test.ts",
  ];
  try {
    await Promise.all(
      files.map((file) =>
        writeFile(
          join(root, file),
          file.startsWith("authored")
            ? "// @variant-skip: authored fixture\n\n"
            : file.startsWith("platform")
              ? "// @platforms: darwin\n\n"
              : "// @layer: e2e\n\n",
        ),
      ),
    );
    const report = `<testsuites>
      <testcase file="pass.test.ts" name="pass [e2e]"/>
      <testcase file="authored.test.ts" name="authored [e2e]"><skipped/></testcase>
      <testcase file="platform.test.ts" name="platform [e2e]"><skipped/></testcase>
      <testcase file="unexpected.test.ts" name="unexpected [e2e]"><skipped/></testcase>
    </testsuites>`;
    expect(await verifyScheduledGuideReport(files, report, root, "linux")).toEqual({
      passed: 1,
      incomplete: ["unexpected.test.ts", "missing.test.ts"],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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

test.each([1, 2, 8, 24])("guide worker count is bounded by available CPUs (%d) and eight workers", (cpus) => {
  expect(guideScenarioTestArgs([], {}, cpus)).toContain(`--parallel=${Math.min(8, cpus)}`);
});

test("guide scenarios preserve an explicit worker count", () => {
  expect(guideScenarioTestArgs(["--parallel=2"], {}, 4)).toEqual(["--parallel=2", "--max-concurrency=1"]);
});

test("the Windows ARM64 guide job caps worker parallelism on all three shards", async () => {
  const workflow = await Bun.file(join(import.meta.dir, "../../.github/workflows/ci.yml")).text();
  const { jobs } = Schema.decodeUnknownSync(
    Schema.Struct({
      jobs: Schema.Struct({
        "guide-scenarios-windows-arm64": Schema.Struct({
          strategy: Schema.Struct({ matrix: Schema.Struct({ shard: Schema.Array(Schema.Number) }) }),
          steps: Schema.Array(
            Schema.Struct({ name: Schema.optional(Schema.String), run: Schema.optional(Schema.String) }),
          ),
        }),
      }),
    }),
  )(Bun.YAML.parse(workflow));
  const job = jobs["guide-scenarios-windows-arm64"];
  expect(job.strategy.matrix.shard).toEqual([1, 2, 3]);
  expect(job.steps.find((step) => step.name === "Run generated guide scenarios")?.run).toBe(
    "bun run scripts/test-reporters/run-guide-scenarios.ts test/scenarios/generated/guides/** --shard=${{ matrix.shard }}/3 --parallel=2",
  );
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
  const ciWorkflow = await Bun.file(join(repoRoot, ".github/workflows/ci.yml")).text();
  const { jobs } = Schema.decodeUnknownSync(
    Schema.Struct({
      jobs: Schema.Struct({
        "guide-e2e-linux-x64-runner": Schema.Struct({
          "timeout-minutes": Schema.Number,
          strategy: Schema.Struct({ matrix: Schema.Struct({ shard: Schema.Array(Schema.Number) }) }),
        }),
      }),
    }),
  )(Bun.YAML.parse(ciWorkflow));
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

const gitIn = (cwd: string, ...args: string[]): string => {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Guide test",
      "-c",
      "user.email=guide@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
};

const writeFiles = async (root: string, files: Readonly<Record<string, string>>): Promise<void> => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
};

const sampleGuideMdx = (id: string, body: string): string => `---
id: ${id}
provider: test
tags: [docs]
---

# ${id}

<Guide>
${body}
</Guide>
`;

test("a companion-only edit selects its owner and one eligible live case, then deletion clears its test", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-case-diff-"));
  const guide = "recipes/sample/README.mdx";
  const companion = "recipes/sample/README.cases.ts";
  const entries = [{ feature: "sample", guide, sources: ["src/sample.ts"] }];
  const cases = `export const cases = [
    { id: "version", layer: "e2e", tags: [], reason: "Verify the version", run: ctx => ctx.runCli("version") },
    { id: "later", layer: "e2e", tags: [], reason: "Verify on other hosts", platforms: ["win32"], run: ctx => ctx.runCli("version") },
  ];`;
  const page = '<Scenario id="read"><Step name="read"><Run command="lando version" /></Step></Scenario>';
  const generated = "test/scenarios/generated/guides/sample";
  try {
    gitIn(root, "init");
    await writeFiles(root, {
      "src/sample.ts": "export const sample = 1;",
      [guide]: sampleGuideMdx("sample", page),
      [companion]: cases,
      "docs/guides/other.mdx": sampleGuideMdx("other", page),
      "test/scenarios/generated/guides/other/smoke.test.ts": header("docs,@smoke", "// @layer: e2e"),
    });
    gitIn(root, "add", ".");
    gitIn(root, "commit", "-m", "base");
    const base = gitIn(root, "rev-parse", "HEAD");
    await writeFiles(root, { [companion]: cases.replace("Verify the version", "Confirm the version") });
    gitIn(root, "add", companion);
    gitIn(root, "commit", "-m", "edit recipe case");
    const head = gitIn(root, "rev-parse", "HEAD");
    const changed = gitIn(root, "diff", "--name-only", base, head).split("\n");
    expect(changed).toEqual([companion]);
    const affected = await selectAffectedGuides({ root, changed, entries, hostPlatform: "linux" });
    expect(affected.diagnostics).toEqual([]);
    expect(affected.guides.map((g) => g.guide)).toEqual([guide]);
    await buildGuideScenarioTests(root, undefined, { onlyGuides: ["sample"] });
    const selected = await expandGuideSelection(
      ["--smoke-e2e", INCLUDE_CHANGED_FLAG],
      root,
      { CI_BASE_SHA: base, CI_HEAD_SHA: head, LANDO_GUIDE_SCENARIO_PLATFORM: "linux" },
      { entries },
    );
    expect(selected.filter((path) => path.startsWith(`./${generated}/`))).toEqual([
      `./${generated}/version.test.ts`,
    ]);
    const generatedFiles = () => readdir(join(root, generated));
    expect(await generatedFiles()).toContain("version.test.ts");
    await rm(join(root, companion));
    const removed = await selectAffectedGuides({
      root,
      changed: gitIn(root, "diff", "--name-only").split("\n"),
      entries,
    });
    const onlyGuides = removed.guides.map((g) => g.guideId);
    expect(onlyGuides).toEqual(["sample"]);
    await buildGuideScenarioTests(root, undefined, { onlyGuides });
    expect(await generatedFiles()).toEqual(["read.test.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

test("--include-changed validates flag pairing and SHA env vars and includes affected non-@smoke e2e scenarios", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-include-changed-"));
  const guides = "test/scenarios/generated/guides/";
  const smokeA = `${guides}alpha/smoke.test.ts`;
  const smokeB = `${guides}beta/smoke.test.ts`;
  const laravel = `${guides}laravel-testing/laravel-tests.test.ts`;
  const statamic = `${guides}statamic-workflow/statamic-site.test.ts`;
  const extraLive = `${guides}extra/live-check.test.ts`;
  const extraHeavy = `${guides}extra/heavy-check.test.ts`;
  const extraSkipped = `${guides}extra/win-only.test.ts`;
  const extraNonE2e = `${guides}extra/plan-check.test.ts`;
  const bunShellCurl = `${guides}bun-shell-scripts/smoke-published-url.test.ts`;
  const entries = [
    {
      feature: "bun-shell-scripts",
      guide: "docs/guides/bun-shell-scripts.mdx",
      sources: ["src/bun-shell.ts"],
    },
    {
      feature: "extra-feature",
      guide: "docs/guides/extra.mdx",
      sources: ["src/extra.ts"],
    },
  ] as const;
  try {
    gitIn(root, "init");
    await writeFiles(root, {
      "src/extra.ts": "export const extra = 1;\n",
      "src/bun-shell.ts": "export const shell = 1;\n",
      "docs/guides/extra.mdx": sampleGuideMdx(
        "extra",
        `  <Scenario id="plan-check">
    <Step name="plan">
      <Run command="lando version" />
    </Step>
  </Scenario>
  <Scenario id="live-check" layer="e2e" timeout={300000}>
    <Step name="run">
      <Run command="lando version" />
    </Step>
    <Step name="cleanup">
      <Cleanup />
      <Run command="lando destroy -y --volumes" />
    </Step>
  </Scenario>
  <Scenario id="heavy-check" layer="e2e" timeout={900000}>
    <Step name="run">
      <Run command="lando version" />
    </Step>
    <Step name="cleanup">
      <Cleanup />
      <Run command="lando destroy -y --volumes" />
    </Step>
  </Scenario>
  <Scenario id="win-only" layer="e2e" platforms={["win32"]}>
    <Step name="run">
      <Run command="lando version" />
    </Step>
    <Step name="cleanup">
      <Cleanup />
      <Run command="lando destroy -y --volumes" />
    </Step>
  </Scenario>`,
      ),
      "docs/guides/bun-shell-scripts.mdx": sampleGuideMdx(
        "bun-shell-scripts",
        `  <Scenario id="smoke-published-url" layer="e2e">
    <Step name="run">
      <Run command="lando version" />
    </Step>
    <Step name="cleanup">
      <Cleanup />
      <Run command="lando destroy -y --volumes" />
    </Step>
  </Scenario>`,
      ),
      [smokeA]: header("docs,@smoke", "// @layer: e2e"),
      [smokeB]: header("docs,@smoke", "// @layer: e2e"),
      [laravel]: header("docs,@smoke", "// @layer: e2e"),
      [statamic]: header("docs,@smoke", "// @layer: e2e"),
      [extraLive]: header("docs", "// @layer: e2e"),
      [extraHeavy]: header("docs", "// @layer: e2e"),
      [extraSkipped]: header("docs", "// @layer: e2e\n// @platforms: win32"),
      [extraNonE2e]: header("docs", ""),
      [bunShellCurl]: header("docs", "// @layer: e2e"),
      ".guide-e2e-timings.json": timingsFile({
        [smokeA]: 200_000,
        [smokeB]: 100_000,
        [laravel]: 60_000,
        [statamic]: 50_000,
      }),
    });
    gitIn(root, "add", ".");
    gitIn(root, "commit", "-m", "base");
    const base = gitIn(root, "rev-parse", "HEAD");

    await writeFile(join(root, "src/extra.ts"), "export const extra = 2;\n");
    await writeFile(join(root, "src/bun-shell.ts"), "export const shell = 2;\n");
    gitIn(root, "add", "src/extra.ts", "src/bun-shell.ts");
    gitIn(root, "commit", "-m", "change covered sources");
    const head = gitIn(root, "rev-parse", "HEAD");

    await expect(expandGuideSelection([INCLUDE_CHANGED_FLAG], root, {})).rejects.toThrow(
      "can only be used with --smoke-e2e",
    );
    await expect(expandGuideSelection(["--non-live", INCLUDE_CHANGED_FLAG], root, {})).rejects.toThrow(
      "can only be used with --smoke-e2e",
    );
    await expect(expandGuideSelection([INCLUDE_DEFERRED_FLAG], root, {})).rejects.toThrow(
      "can only be used with --include-changed",
    );
    await expect(expandGuideSelection(["--smoke-e2e", INCLUDE_DEFERRED_FLAG], root, {})).rejects.toThrow(
      "can only be used with --include-changed",
    );
    await expect(expandGuideSelection(["--non-live", INCLUDE_DEFERRED_FLAG], root, {})).rejects.toThrow(
      "can only be used with --include-changed",
    );
    await expect(
      expandGuideSelection(["--smoke-e2e", INCLUDE_CHANGED_FLAG], root, { CI_BASE_SHA: base }),
    ).rejects.toThrow("requires both CI_BASE_SHA and CI_HEAD_SHA");

    // Without SHAs (e.g. push to main), --include-changed is a no-op running @smoke only.
    expect(await expandGuideSelection(["--smoke-e2e", INCLUDE_CHANGED_FLAG], root, {}, { entries })).toEqual([
      `./${smokeA}`,
      `./${smokeB}`,
      `./${laravel}`,
      `./${statamic}`,
      "--test-name-pattern=@smoke.*\\[e2e\\]",
    ]);

    const notices: string[] = [];
    const env = {
      CI_BASE_SHA: base,
      CI_HEAD_SHA: head,
      LANDO_GUIDE_SCENARIO_PLATFORM: "linux",
    };
    const unsharded = await expandGuideSelection(["--smoke-e2e", INCLUDE_CHANGED_FLAG], root, env, {
      entries,
      onNotice: (line) => notices.push(line),
    });
    expect(unsharded).toEqual([
      `./${smokeA}`,
      `./${smokeB}`,
      `./${extraLive}`,
      `./${laravel}`,
      `./${statamic}`,
      "--test-name-pattern=\\[e2e\\]",
    ]);
    const warnings = notices.filter((line) => line.startsWith("::warning title=guide-e2e-changed::"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(extraHeavy);
    expect(warnings[0]).toContain(bunShellCurl);
    expect(warnings[0]).not.toContain(extraLive);
    expect(warnings[0]).toContain("bun run ci-defer <PR>");
    expect(warnings[0]).toContain("docs/contributing/ci.md#request-live-guides-before-review");

    // A PR-CI run that defers only a nightly-only scenario points to nightly, not live guides.
    const nightlyNotices: string[] = [];
    const nightlySummary = join(root, "nightly-summary.md");
    const nightlyOnly = await expandGuideSelection(
      ["--smoke-e2e", INCLUDE_CHANGED_FLAG],
      root,
      { ...env, GITHUB_STEP_SUMMARY: nightlySummary },
      {
        entries: entries.filter((entry) => entry.feature === "bun-shell-scripts"),
        onNotice: (line) => nightlyNotices.push(line),
      },
    );
    expect(nightlyOnly).toEqual([
      `./${smokeA}`,
      `./${smokeB}`,
      `./${laravel}`,
      `./${statamic}`,
      "--test-name-pattern=@smoke.*\\[e2e\\]",
    ]);
    const nightlyWarnings = nightlyNotices.filter((line) =>
      line.startsWith("::warning title=guide-e2e-changed::"),
    );
    expect(nightlyWarnings).toHaveLength(1);
    expect(nightlyWarnings[0]).toContain(bunShellCurl);
    expect(nightlyWarnings[0]).not.toContain("bun run ci-defer");
    const nightlySummaryText = await readFile(nightlySummary, "utf8");
    expect(nightlySummaryText).toContain(bunShellCurl);
    expect(nightlySummaryText).not.toContain("bun run ci-defer");

    // Sharding places the extra file in exactly one shard, widening only that shard's pattern,
    // and reports global deferrals only on shard 1.
    const shard1Notices: string[] = [];
    const shard2Notices: string[] = [];
    const summary = join(root, "step-summary.md");
    await writeFile(summary, "Existing results\n");
    const shardedEnv = { ...env, GITHUB_STEP_SUMMARY: summary };
    const shard1 = await expandGuideSelection(
      ["--smoke-e2e", INCLUDE_CHANGED_FLAG, "--shard=1/2"],
      root,
      shardedEnv,
      {
        entries,
        onNotice: (line) => shard1Notices.push(line),
      },
    );
    const shard2 = await expandGuideSelection(
      ["--smoke-e2e", INCLUDE_CHANGED_FLAG, "--shard=2/2"],
      root,
      shardedEnv,
      {
        entries,
        onNotice: (line) => shard2Notices.push(line),
      },
    );
    const shardFiles = (args: ReadonlyArray<string>) => args.filter((arg) => arg.startsWith("./"));
    expect([...shardFiles(shard1), ...shardFiles(shard2)].sort()).toEqual([
      `./${smokeA}`,
      `./${smokeB}`,
      `./${extraLive}`,
      `./${laravel}`,
      `./${statamic}`,
    ]);
    const withExtra = shardFiles(shard1).includes(`./${extraLive}`) ? shard1 : shard2;
    const smokeOnly = withExtra === shard1 ? shard2 : shard1;
    expect(withExtra).toContain("--test-name-pattern=\\[e2e\\]");
    expect(smokeOnly).toContain("--test-name-pattern=@smoke.*\\[e2e\\]");
    expect(shard1Notices.filter((line) => line.startsWith("::warning"))).toHaveLength(1);
    expect(shard2Notices.filter((line) => line.startsWith("::warning"))).toHaveLength(0);
    const summaryLines = (await readFile(summary, "utf8")).split("\n");
    expect(summaryLines[0]).toBe("Existing results");
    expect(summaryLines.filter((line) => line.startsWith("##"))).toHaveLength(1);
    expect(summaryLines.filter((line) => line.startsWith("- "))).toEqual([
      expect.stringMatching(/smoke-published-url\.test\.ts.*CURL_CA_BUNDLE/),
      expect.stringMatching(/heavy-check\.test\.ts.*900000ms\s*>\s*600000ms/),
    ]);
    const summaryText = summaryLines.join("\n");
    expect(summaryText).toContain("bun run ci-defer <PR>");
    expect(summaryText).toContain("docs/contributing/ci.md#request-live-guides-before-review");
    expect([...shard1Notices, ...shard2Notices].filter((line) => line.includes("Including 1"))).toHaveLength(
      1,
    );

    // Exceeding the cap falls back to @smoke only and reports every deferral.
    const capNoticesShard1: string[] = [];
    const capNoticesShard2: string[] = [];
    const capSummary = join(root, "cap-summary.md");
    const capped = await expandGuideSelection(
      ["--smoke-e2e", INCLUDE_CHANGED_FLAG, "--shard=1/2"],
      root,
      { ...env, GITHUB_STEP_SUMMARY: capSummary },
      {
        entries,
        maxChangedE2e: 0,
        onNotice: (line) => capNoticesShard1.push(line),
      },
    );
    await expandGuideSelection(["--smoke-e2e", INCLUDE_CHANGED_FLAG, "--shard=2/2"], root, env, {
      entries,
      maxChangedE2e: 0,
      onNotice: (line) => capNoticesShard2.push(line),
    });
    expect(capped).not.toContain(`./${extraLive}`);
    expect(capped).toContain("--test-name-pattern=@smoke.*\\[e2e\\]");
    expect(capNoticesShard1.filter((line) => line.startsWith("::warning"))).toEqual([
      expect.stringContaining(extraLive),
    ]);
    expect((await readFile(capSummary, "utf8")).split("\n").find((line) => line.includes(extraLive))).toMatch(
      /1\b.*0\b.*@smoke/,
    );
    expect(await readFile(capSummary, "utf8")).toContain("bun run ci-defer <PR>");
    expect(capNoticesShard2).toEqual([]);

    // Unavailable commit history warns and falls back to @smoke only instead of failing shards.
    const missingHistoryNotices: string[] = [];
    const fallback = await expandGuideSelection(
      ["--smoke-e2e", INCLUDE_CHANGED_FLAG],
      root,
      { CI_BASE_SHA: "f".repeat(40), CI_HEAD_SHA: head },
      { entries, onNotice: (line) => missingHistoryNotices.push(line) },
    );
    expect(fallback).toEqual([
      `./${smokeA}`,
      `./${smokeB}`,
      `./${laravel}`,
      `./${statamic}`,
      "--test-name-pattern=@smoke.*\\[e2e\\]",
    ]);
    expect(missingHistoryNotices).toHaveLength(1);
    expect(missingHistoryNotices[0]).toContain("::warning title=guide-e2e-changed::");

    // Non-git directories still fail closed with CI_BASE_SHA/CI_HEAD_SHA remediation.
    const nonGitRoot = await mkdtemp(join(tmpdir(), "guide-non-git-"));
    try {
      await writeFiles(nonGitRoot, { [smokeA]: header("docs,@smoke", "// @layer: e2e") });
      await expect(
        expandGuideSelection(["--smoke-e2e", INCLUDE_CHANGED_FLAG], nonGitRoot, env, { entries }),
      ).rejects.toMatchObject({
        _tag: "GitChangeError",
        remediation: expect.stringContaining("CI_BASE_SHA and CI_HEAD_SHA"),
      });
    } finally {
      await rm(nonGitRoot, { recursive: true, force: true });
    }

    // A missing generated file fails closed rather than silently skipping the changed scenario.
    await rm(join(root, extraLive));
    await expect(
      expandGuideSelection(["--smoke-e2e", INCLUDE_CHANGED_FLAG], root, env, { entries }),
    ).rejects.toThrow(`missing on disk: ${extraLive}`);

    // Restoring extraLive and removing @smoke from a timed file still fails stale-timing validation.
    await writeFile(join(root, extraLive), header("docs", "// @layer: e2e"));
    await writeFile(join(root, smokeB), header("docs", "// @layer: e2e"));
    await expect(
      expandGuideSelection(["--smoke-e2e", INCLUDE_CHANGED_FLAG, "--shard=1/2"], root, env, { entries }),
    ).rejects.toThrow(`Timed scenarios missing from the @smoke [e2e] inventory: ${smokeB}.`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("--include-deferred admits cap-deferred scenarios into shards and keeps nightly-only deferred", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-include-deferred-"));
  const guides = "test/scenarios/generated/guides/";
  const smokeA = `${guides}alpha/smoke.test.ts`;
  const smokeB = `${guides}beta/smoke.test.ts`;
  const timeout = `${guides}extra/heavy-check.test.ts`;
  const eligible = `${guides}extra/live-check.test.ts`;
  const nightly = `${guides}bun-shell-scripts/smoke-published-url.test.ts`;
  const laravel = `${guides}laravel-testing/laravel-tests.test.ts`;
  const statamic = `${guides}statamic-workflow/statamic-site.test.ts`;
  const entries = [
    {
      feature: "bun-shell-scripts",
      guide: "docs/guides/bun-shell-scripts.mdx",
      sources: ["src/bun-shell.ts"],
    },
    {
      feature: "extra-feature",
      guide: "docs/guides/extra.mdx",
      sources: ["src/extra.ts"],
    },
  ] as const;
  try {
    gitIn(root, "init");
    await writeFiles(root, {
      "src/extra.ts": "export const extra = 1;\n",
      "src/bun-shell.ts": "export const shell = 1;\n",
      "docs/guides/extra.mdx": sampleGuideMdx(
        "extra",
        `  <Scenario id="live-check" layer="e2e" timeout={300000}>
    <Step name="run">
      <Run command="lando version" />
    </Step>
    <Step name="cleanup">
      <Cleanup />
      <Run command="lando destroy -y --volumes" />
    </Step>
  </Scenario>
  <Scenario id="heavy-check" layer="e2e" timeout={900000}>
    <Step name="run">
      <Run command="lando version" />
    </Step>
    <Step name="cleanup">
      <Cleanup />
      <Run command="lando destroy -y --volumes" />
    </Step>
  </Scenario>`,
      ),
      "docs/guides/bun-shell-scripts.mdx": sampleGuideMdx(
        "bun-shell-scripts",
        `  <Scenario id="smoke-published-url" layer="e2e">
    <Step name="run">
      <Run command="lando version" />
    </Step>
    <Step name="cleanup">
      <Cleanup />
      <Run command="lando destroy -y --volumes" />
    </Step>
  </Scenario>`,
      ),
      [smokeA]: header("docs,@smoke", "// @layer: e2e"),
      [smokeB]: header("docs,@smoke", "// @layer: e2e"),
      [laravel]: header("docs,@smoke", "// @layer: e2e"),
      [statamic]: header("docs,@smoke", "// @layer: e2e"),
      [timeout]: header("docs", "// @layer: e2e"),
      [eligible]: header("docs", "// @layer: e2e"),
      [nightly]: header("docs", "// @layer: e2e"),
      ".guide-e2e-timings.json": timingsFile({
        [smokeA]: 200_000,
        [smokeB]: 100_000,
        [laravel]: 60_000,
        [statamic]: 50_000,
      }),
    });
    gitIn(root, "add", ".");
    gitIn(root, "commit", "-m", "base");
    const base = gitIn(root, "rev-parse", "HEAD");
    await writeFile(join(root, "src/extra.ts"), "export const extra = 2;\n");
    await writeFile(join(root, "src/bun-shell.ts"), "export const shell = 2;\n");
    gitIn(root, "add", "src/extra.ts", "src/bun-shell.ts");
    gitIn(root, "commit", "-m", "change covered sources");
    const head = gitIn(root, "rev-parse", "HEAD");
    const env = { CI_BASE_SHA: base, CI_HEAD_SHA: head, LANDO_GUIDE_SCENARIO_PLATFORM: "linux" };
    const smokeFiles = [smokeA, smokeB, laravel, statamic];

    const prWeights = await collectChangedNonSmokeE2eFiles(
      { root, smokeFiles, env, reportDeferrals: false, includeDeferred: false },
      { entries },
    );
    expect(prWeights.files).toEqual([eligible]);
    expect(prWeights.weights.get(eligible)).toBe(75_000);

    const deferredWeights = await collectChangedNonSmokeE2eFiles(
      { root, smokeFiles, env, reportDeferrals: false, includeDeferred: true },
      { entries },
    );
    expect(deferredWeights.files).toEqual([timeout, eligible]);
    expect(deferredWeights.weights.get(timeout)).toBe(900_000);
    expect(deferredWeights.weights.get(eligible)).toBe(300_000);

    const notices: string[] = [];
    const selected = await expandGuideSelection(
      ["--smoke-e2e", INCLUDE_CHANGED_FLAG, INCLUDE_DEFERRED_FLAG],
      root,
      env,
      { entries, onNotice: (line) => notices.push(line) },
    );
    expect(selected).toEqual([
      `./${smokeA}`,
      `./${smokeB}`,
      `./${timeout}`,
      `./${eligible}`,
      `./${laravel}`,
      `./${statamic}`,
      "--test-name-pattern=\\[e2e\\]",
    ]);
    const warnings = notices.filter((line) => line.startsWith("::warning title=guide-e2e-changed::"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(nightly);
    expect(warnings[0]).not.toContain(timeout);
    expect(warnings[0]).not.toContain("bun run ci-defer");

    const shardFiles = async (spec: string) =>
      (
        await expandGuideSelection(
          ["--smoke-e2e", INCLUDE_CHANGED_FLAG, INCLUDE_DEFERRED_FLAG, spec],
          root,
          env,
          { entries },
        )
      ).filter((arg) => arg.startsWith("./"));
    const shard1 = await shardFiles("--shard=1/2");
    const shard2 = await shardFiles("--shard=2/2");
    expect([...shard1, ...shard2].sort()).toEqual(
      [smokeA, smokeB, timeout, eligible, laravel, statamic].map((path) => `./${path}`).sort(),
    );
    expect(shard1.length).toBeGreaterThan(0);
    expect(shard2.length).toBeGreaterThan(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
