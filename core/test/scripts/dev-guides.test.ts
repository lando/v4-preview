import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, relative, resolve } from "node:path";

import {
  discoverGuideMdxFiles,
  resolveGeneratedGuideTestRoot,
} from "../../../scripts/build-guide-scenarios.ts";
import { missingGeneratedGuideIds } from "../../../scripts/guides/dev-guides-pipeline.ts";
import {
  computeAffectedGuides,
  parseDevGuidesArgs,
  scenarioTargets,
} from "../../../scripts/guides/dev-guides-selection.ts";
import { isRecipeGuideSource } from "../../../scripts/guides/discovery.ts";
import { type DevGuidesWorkspace, makeDevGuidesWorkspace } from "./fixtures/dev-guides-workspace.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
let workspacePromise: Promise<DevGuidesWorkspace> | undefined;
const fixtureWorkspace = (): Promise<DevGuidesWorkspace> =>
  (workspacePromise ??= makeDevGuidesWorkspace(repoRoot));
const prepareFixtureWorkspace = async (): Promise<void> => {
  await fixtureWorkspace();
};
const generatedRoot = (root: string) => resolve(root, "test/scenarios/generated/guides");
afterAll(async () => {
  const workspace = await workspacePromise?.catch(() => undefined);
  await workspace?.dispose();
});

const workspaceEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env, PATH: [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter) };
  Reflect.deleteProperty(env, "LANDO_DEV_GUIDES_GENERATED_ROOT");
  return env;
};

const guideContent = (guideId: string, run = '<Run command="version" />'): string =>
  [
    "---",
    `id: ${guideId}`,
    "provider: test",
    "---",
    "",
    "<Guide>",
    '  <Scenario id="runs">',
    '    <Step name="run">',
    `      ${run}`,
    "    </Step>",
    "  </Scenario>",
    "</Guide>",
    "",
  ].join("\n");

const versionCase = (expected: number, checkMode = false): string => `import { expect } from "bun:test";
import { Effect } from "effect";
import type { GuideCase } from "../../scripts/guides/guide-case.ts";
export const cases: readonly GuideCase[] = [
  {
    id: "compare", reason: "Check the version result", tags: ["case"], layer: "scenario",
    run: context => Effect.gen(function* () {
      const result = yield* context.runCli("version");
      expect(result.exitCode).toBe(${expected});
      ${checkMode ? 'expect(["first", "second"]).toContain(context.variant.mode ?? "");' : ""}
    }),
  },
];
`;

const writeGuide = async (guideId: string, content: string): Promise<string> => {
  const { root } = await fixtureWorkspace();
  const guidePath = resolve(root, "docs/guides", `${guideId}.mdx`);
  await mkdir(dirname(guidePath), { recursive: true });
  await Bun.write(guidePath, content);
  return `docs/guides/${guideId}.mdx`;
};

const removeGuide = async (guideId: string): Promise<void> => {
  const workspace = await workspacePromise?.catch(() => undefined);
  if (workspace === undefined) return;
  await rm(resolve(workspace.root, "docs/guides", `${guideId}.mdx`), { force: true });
  await rm(resolve(workspace.root, "docs/guides", guideId), { force: true, recursive: true });
  await rm(resolve(generatedRoot(workspace.root), guideId), { force: true, recursive: true });
};

interface SpawnResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly generatedGuideIds: readonly string[];
  /** True when a pre-seeded file outside the requested guides survived the run. */
  readonly seedSurvived?: boolean;
}

interface RunDevGuidesOptions {
  readonly seed?: { readonly guideId: string; readonly file: string };
}

const runDevGuides = async (
  args: ReadonlyArray<string>,
  options: RunDevGuidesOptions = {},
): Promise<SpawnResult> => {
  const workspace = await fixtureWorkspace();
  const isolatedParent = resolve(workspace.root, "node_modules/.cache");
  await mkdir(isolatedParent, { recursive: true });
  const isolatedGeneratedRoot = await mkdtemp(resolve(isolatedParent, "lando-dev-guides-generated-"));
  try {
    if (options.seed !== undefined) {
      const seedDir = resolve(isolatedGeneratedRoot, options.seed.guideId);
      await mkdir(seedDir, { recursive: true });
      await Bun.write(resolve(seedDir, options.seed.file), "// pre-seeded\n");
    }
    const proc = Bun.spawn({
      cmd: [process.execPath, "run", "scripts/dev-guides.ts", ...args],
      cwd: workspace.root,
      env: {
        ...workspaceEnv(),
        LANDO_DEV_GUIDES_GENERATED_ROOT: isolatedGeneratedRoot,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const generatedGuideIds = await readdir(isolatedGeneratedRoot).catch(() => []);
    const seedSurvived =
      options.seed === undefined
        ? undefined
        : await Bun.file(resolve(isolatedGeneratedRoot, options.seed.guideId, options.seed.file)).exists();
    return {
      exitCode,
      stdout,
      stderr,
      generatedGuideIds,
      ...(seedSurvived === undefined ? {} : { seedSurvived }),
    };
  } finally {
    await rm(isolatedGeneratedRoot, { force: true, recursive: true });
  }
};

describe("dev:guides argument parsing", () => {
  test("defaults to watch mode with no guide path", () => {
    const options = parseDevGuidesArgs([]);
    expect(options.once).toBe(false);
    expect(options.guidePaths).toEqual([]);
  });

  test("parses --once", () => {
    expect(parseDevGuidesArgs(["--once"]).once).toBe(true);
  });

  test("parses a single-guide path positional", () => {
    const options = parseDevGuidesArgs(["docs/guides/sample.mdx"]);
    expect(options.guidePaths).toEqual(["docs/guides/sample.mdx"]);
    expect(options.once).toBe(false);
  });

  test("accepts several guide paths only with --once", () => {
    const options = parseDevGuidesArgs(["--once", "docs/guides/one.mdx", "docs/guides/two.mdx"]);
    expect(options.once).toBe(true);
    expect(options.guidePaths).toEqual(["docs/guides/one.mdx", "docs/guides/two.mdx"]);
    expect(() => parseDevGuidesArgs(["docs/guides/one.mdx", "docs/guides/two.mdx"])).toThrow(
      "only with --once",
    );
  });

  test("rejects unknown flags", () => {
    expect(() => parseDevGuidesArgs(["--nope"])).toThrow();
  });
});

describe("resolveGeneratedGuideTestRoot", () => {
  test("allows only canonical direct test-owned cache children", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "lando-dev-guides-root-"));
    const cacheRoot = resolve(root, "node_modules/.cache");
    const valid = resolve(cacheRoot, "lando-dev-guides-generated-valid");
    const outside = resolve(root, "outside");
    const sibling = resolve(root, "node_modules/.cache-sibling/lando-dev-guides-generated-sibling");
    const nested = resolve(cacheRoot, "lando-dev-guides-generated-parent/child");
    const link = resolve(cacheRoot, "lando-dev-guides-generated-link");
    let linkCreated = false;
    try {
      for (const directory of [valid, outside, sibling, nested]) {
        await mkdir(directory, { recursive: true });
      }
      await symlink(outside, link, "junction");
      linkCreated = true;
      expect(resolveGeneratedGuideTestRoot(valid, root)).toBe(await realpath(valid));
      for (const rejected of [".", root, outside, sibling, nested, link]) {
        expect(() => resolveGeneratedGuideTestRoot(rejected, root)).toThrow(
          "must name a direct lando-dev-guides-generated-* child",
        );
      }
    } finally {
      if (linkCreated) await unlink(link);
      await rm(root, { force: true, recursive: true });
    }
  });
});

describe("computeAffectedGuides", () => {
  const ctx = {
    allGuideIds: ["alpha", "beta"],
    guidePathToId: new Map([
      ["docs/guides/alpha.mdx", "alpha"],
      ["docs/guides/nested/beta.mdx", "beta"],
    ]),
  };

  test("an MDX change maps to that guide only", () => {
    expect(computeAffectedGuides("docs/guides/alpha.mdx", ctx)).toEqual(["alpha"]);
    expect(computeAffectedGuides("docs/guides/nested/beta.mdx", ctx)).toEqual(["beta"]);
  });

  test("watching a removed companion selects its surviving page and ignores unrelated recipe files", () => {
    const page = "recipes/demo/README.mdx";
    const file = "recipes/demo/README.cases.ts";
    expect(isRecipeGuideSource(page)).toBe(true);
    expect(isRecipeGuideSource(file)).toBe(true);
    expect(isRecipeGuideSource("recipes/demo/subdir/README.cases.ts")).toBe(false);
    expect(isRecipeGuideSource("recipes/demo/.scaffold/default.md")).toBe(false);
    expect(
      computeAffectedGuides(file, {
        allGuideIds: ["demo", "other"],
        guidePathToId: new Map([[page, "demo"]]),
      }),
    ).toEqual(["demo"]);
  });

  test("watch regenerates prose edits but checks only executable or pinned pages", () => {
    const prose = "docs/guides/reference.mdx";
    const changed = computeAffectedGuides(prose, { ...ctx, guidePathToId: new Map([[prose, "reference"]]) });
    expect(changed).toEqual(["reference"]);
    expect(scenarioTargets(changed, ctx)).toEqual([]);
    expect(scenarioTargets([...changed, "alpha"], ctx)).toEqual(["alpha"]);
    expect(scenarioTargets(changed, { ...ctx, singleGuideId: "reference" })).toEqual(changed);
  });

  test("a production-source change affects every guide", () => {
    expect(computeAffectedGuides("core/src/foo.ts", ctx)).toEqual(["alpha", "beta"]);
    expect(computeAffectedGuides("sdk/src/bar.ts", ctx)).toEqual(["alpha", "beta"]);
    expect(computeAffectedGuides("plugins/service-lando/src/x.ts", ctx)).toEqual(["alpha", "beta"]);
    expect(computeAffectedGuides("scripts/build-guide-scenarios.ts", ctx)).toEqual(["alpha", "beta"]);
  });

  test("single-guide mode pins every change to the one guide", () => {
    const single = { ...ctx, singleGuideId: "alpha" };
    expect(computeAffectedGuides("core/src/foo.ts", single)).toEqual(["alpha"]);
    expect(computeAffectedGuides("docs/guides/nested/beta.mdx", single)).toEqual(["alpha"]);
  });
});

describe("missingGeneratedGuideIds", () => {
  test("reports every requested guide without generated output", () => {
    expect(missingGeneratedGuideIds(["alpha", "beta", "gamma"], ["alpha", "gamma"])).toEqual(["beta"]);
    expect(missingGeneratedGuideIds(["alpha", "beta"], [])).toEqual(["alpha", "beta"]);
  });
});

describe("pruneOrphanGeneratedGuides", () => {
  beforeAll(prepareFixtureWorkspace, 60_000);

  test("removes generated dirs without a matching guide id and keeps valid ones", async () => {
    const workspace = await fixtureWorkspace();
    const orphanId = "dev-guides-orphan-prune";
    const keepId = "dev-guides-keep-prune";
    const orphanDir = resolve(generatedRoot(workspace.root), orphanId);
    const keepDir = resolve(generatedRoot(workspace.root), keepId);
    try {
      await mkdir(orphanDir, { recursive: true });
      await mkdir(keepDir, { recursive: true });
      await Bun.write(resolve(orphanDir, "stale.test.ts"), "// stale\n");
      await Bun.write(resolve(keepDir, "live.test.ts"), "// live\n");

      // Invoke the real pruning function from the copied script so it cannot
      // remove generated scenarios from the developer's checkout.
      const proc = Bun.spawn({
        cmd: [
          process.execPath,
          "-e",
          `import { pruneOrphanGeneratedGuides } from "./scripts/guides/dev-guides-pipeline.ts"; await pruneOrphanGeneratedGuides(new Set([${JSON.stringify(keepId)}]));`,
        ],
        cwd: workspace.root,
        env: workspaceEnv(),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(code, stderr).toBe(0);

      expect(await Bun.file(resolve(orphanDir, "stale.test.ts")).exists()).toBe(false);
      expect(await Bun.file(resolve(keepDir, "live.test.ts")).exists()).toBe(true);
    } finally {
      await rm(orphanDir, { force: true, recursive: true });
      await rm(keepDir, { force: true, recursive: true });
    }
  });
});

describe.serial("dev:guides one-shot pipeline", () => {
  beforeAll(async () => {
    // Exercise the real nested runner without per-test success lines, even on verbose hosts.
    const { root } = await fixtureWorkspace();
    const bunfig = Bun.file(resolve(root, "bunfig.toml"));
    const quiet = (await bunfig.text()).replace(/^\[test\]$/m, "[test]\nonlyFailures = true");
    expect(Bun.TOML.parse(quiet)).toMatchObject({ test: { onlyFailures: true } });
    await Bun.write(bunfig, quiet);
  }, 60_000);

  test("typecheck:guides checks existing scenario output without regenerating or running it", async () => {
    const { root } = await fixtureWorkspace();
    const id = "generated-check";
    const page = "prose-only";
    const check = () =>
      Bun.spawnSync([process.execPath, "run", "typecheck:guides"], {
        cwd: root,
        env: workspaceEnv(),
      });
    try {
      await writeGuide(page, `---\nid: ${page}\nprovider: test\n---\n\n# Reference\n`);
      await writeGuide(id, guideContent(id));
      const missing = check();
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr.toString()).toContain(`no generated scenario output found for ${id}`);

      const file = resolve(generatedRoot(root), id, "runs.test.ts");
      await Bun.write(file, 'const value: number = "wrong";\n');
      const invalid = check();
      expect(invalid.exitCode).not.toBe(0);
      expect(invalid.stdout.toString() + invalid.stderr.toString()).toContain("TS2322");

      await Bun.write(file, 'throw new Error("must not execute scenarios");\n');
      const valid = check();
      expect(valid.exitCode, valid.stdout.toString() + valid.stderr.toString()).toBe(0);
    } finally {
      await removeGuide(id);
      await removeGuide(page);
    }
  }, 60_000);

  test("fixture guides are outside source discovery and Git's tracked tree", async () => {
    const guideId = "dev-guides-isolation";
    try {
      const path = await writeGuide(guideId, guideContent(guideId));
      const workspace = await fixtureWorkspace();
      expect(await discoverGuideMdxFiles(workspace.root)).toContain(path);
      const checkoutPaths = await discoverGuideMdxFiles(repoRoot);
      expect(checkoutPaths).not.toContain(path);
      const ignored = Bun.spawn({
        cmd: [
          "git",
          "check-ignore",
          "--quiet",
          relative(repoRoot, resolve(workspace.root, path)).replaceAll("\\", "/"),
        ],
        cwd: repoRoot,
        stdout: "ignore",
        stderr: "pipe",
      });
      expect(await ignored.exited).toBe(0);
    } finally {
      await removeGuide(guideId);
    }
  });

  test("runs a recipe case alongside MDX and records only an internal transcript", async () => {
    const { root } = await fixtureWorkspace();
    const guideId = "dev-guides-recipe";
    const dir = resolve(root, "recipes", guideId);
    try {
      await Bun.write(
        resolve(dir, "README.mdx"),
        guideContent(guideId).replace("provider: test", "provider: test\naxes:\n  mode: [first, second]"),
      );
      await Bun.write(resolve(dir, "README.cases.ts"), versionCase(0, true));
      const result = await runDevGuides(["--once", `recipes/${guideId}/README.cases.ts`]);
      const output = result.stdout + result.stderr;
      expect(result.exitCode, output).toBe(0);
      expect(output).toContain("4 pass");
      const mdx = Bun.file(resolve(root, "dist/transcripts/guides", guideId, "runs.json"));
      expect(await mdx.json()).toMatchObject({ guideId, scenarioId: "runs", exitStatus: "pass" });
      for (const mode of ["first", "second"]) {
        const transcript = `guides/${guideId}/compare.mode=${mode}.json`;
        expect(await Bun.file(resolve(root, "dist/transcripts", transcript)).json()).toMatchObject({
          guideId,
          scenarioId: "compare",
          render: false,
          exitStatus: "pass",
        });
        expect(await Bun.file(resolve(root, "dist/transcripts/public", transcript)).exists()).toBe(false);
      }
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  }, 120_000);

  test("maps a failing companion to the assertion line and keeps the generated frame", async () => {
    const { root } = await fixtureWorkspace();
    const id = "dev-guides-case";
    const source = `docs/guides/${id}.cases.ts`;
    try {
      const page = await writeGuide(id, guideContent(id));
      await Bun.write(resolve(root, source), versionCase(1));
      const result = await runDevGuides(["--once", page]);
      const output = result.stdout + result.stderr;
      expect(result.exitCode, output).toBe(1);
      expect(output).toContain(`at ${source}:9`);
      expect(output).toContain("Generated: ");
      const rerun = output.match(/^Re-run: bun (.+)$/m)?.[1];
      expect(rerun).toBe(`run docs:scenario ${id} --scenario compare`);
      const transcripts = resolve(root, "dist/transcripts/guides", id);
      const companion = resolve(transcripts, "compare.json");
      expect(await Bun.file(companion).json()).toMatchObject({ scenarioId: "compare", exitStatus: "fail" });
      // Only transcripts written by the suggested rerun can prove which scenarios it selected.
      await rm(transcripts, { recursive: true });
      await Bun.write(resolve(root, source), versionCase(0));
      const fixed = Bun.spawnSync([process.execPath, ...(rerun ?? "").split(" ")], {
        cwd: root,
        env: workspaceEnv(),
      });
      const report = fixed.stdout.toString() + fixed.stderr.toString();
      expect(fixed.exitCode, report).toBe(0);
      expect(report).toContain("1 pass");
      expect(await readdir(transcripts)).toEqual(["compare.json"]);
      expect(await Bun.file(companion).json()).toMatchObject({
        guideId: id,
        scenarioId: "compare",
        exitStatus: "pass",
      });
    } finally {
      await rm(resolve(root, source), { force: true });
      await removeGuide(id);
    }
  }, 120_000);

  test("watch waits on a missing owner and recovers when the companion is removed and the page arrives", async () => {
    const { root } = await fixtureWorkspace();
    const id = "dev-guides-watch-case";
    const source = `docs/guides/${id}.cases.ts`;
    await Bun.write(resolve(root, source), versionCase(0));
    const proc = Bun.spawn([process.execPath, "run", "scripts/dev-guides.ts", source], {
      cwd: root,
      env: workspaceEnv(),
      stdout: "ignore",
      stderr: "pipe",
    });
    let log = "";
    const output = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stderr as unknown as AsyncIterable<Uint8Array>)
        log += decoder.decode(chunk);
    })();
    const until = async (ready: () => Promise<boolean> | boolean) => {
      const deadline = Date.now() + 20_000;
      while (!(await ready()) && Date.now() < deadline) await Bun.sleep(50);
      expect(await ready(), log).toBe(true);
    };
    try {
      await until(() => log.includes("watching for changes"));
      await unlink(resolve(root, source));
      await until(() => log.includes("no guide found"));
      await Bun.sleep(650);
      expect(log.match(/no guide found/g)).toHaveLength(1);
      await writeGuide(id, guideContent(id));
      await until(() => Bun.file(resolve(generatedRoot(root), id, "runs.test.ts")).exists());
    } finally {
      proc.kill("SIGINT");
      await proc.exited;
      await output;
      await rm(resolve(root, source), { force: true });
      await removeGuide(id);
    }
  }, 60_000);

  test("runs a green guide and reports a pass", async () => {
    const guideId = "dev-guides-green";
    try {
      const path = await writeGuide(guideId, guideContent(guideId));
      const result = await runDevGuides(["--once", path]);

      expect(result.exitCode, [result.stdout, result.stderr].join(String.fromCharCode(10))).toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("1 pass");
      expect(result.generatedGuideIds).toContain(guideId);
    } finally {
      await removeGuide(guideId);
    }
  }, 60000);

  test("surfaces a source-mapped failure for a red guide", async () => {
    const guideId = "dev-guides-red";
    try {
      const path = await writeGuide(
        guideId,
        guideContent(guideId, '<Run command="version" expectExit={1} />'),
      );
      const result = await runDevGuides(["--once", path]);
      const combined = `${result.stdout}${result.stderr}`;

      expect(result.exitCode).not.toBe(0);
      expect(combined).toContain(`at docs/guides/${guideId}.mdx:`);
      expect(combined).toContain(`[${guideId}:runs]`);
    } finally {
      await removeGuide(guideId);
    }
  }, 60000);

  test("an all-guides run checks and runs scenarios alongside prose-only pages", async () => {
    const page = "dev-guides-reference";
    const guide = "dev-guides-executable";
    try {
      await writeGuide(page, `---\nid: ${page}\nprovider: test\n---\n\n# Reference\n`);
      await writeGuide(guide, guideContent(guide));
      const result = await runDevGuides(["--once"]);
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      expect(result.generatedGuideIds).toEqual([guide]);
      expect(result.stdout + result.stderr).toContain("1 pass");
    } finally {
      await removeGuide(page);
      await removeGuide(guide);
    }
  }, 60_000);

  test("fails when a requested guide emits no scenarios", async () => {
    const guideId = "dev-guides-empty";
    try {
      const path = await writeGuide(
        guideId,
        ["---", `id: ${guideId}`, "provider: test", "---", "", "<Guide />", ""].join("\n"),
      );
      const result = await runDevGuides(["--once", path]);
      const combined = `${result.stdout}${result.stderr}`;

      expect(result.exitCode).not.toBe(0);
      expect(combined).toContain("no generated scenario output");
      expect(result.generatedGuideIds).not.toContain(guideId);
    } finally {
      await removeGuide(guideId);
    }
  }, 60000);

  test("single-guide path isolates the loop to one guide", async () => {
    const targetId = "dev-guides-only-target";
    const otherId = "dev-guides-only-other";
    try {
      const targetPath = await writeGuide(targetId, guideContent(targetId));
      await writeGuide(otherId, guideContent(otherId));
      const workspace = await fixtureWorkspace();
      await rm(resolve(generatedRoot(workspace.root), otherId), { force: true, recursive: true });

      const result = await runDevGuides(["--once", targetPath]);

      expect(result.exitCode).toBe(0);
      expect(result.generatedGuideIds).toContain(targetId);
      // The non-target guide must not be generated or executed by single-guide mode.
      expect(result.generatedGuideIds).not.toContain(otherId);
      expect(`${result.stdout}${result.stderr}`).toContain("1 pass");
    } finally {
      await removeGuide(targetId);
      await removeGuide(otherId);
    }
  }, 60000);

  test("exits cleanly on SIGINT during the initial pass", async () => {
    const guideId = "dev-guides-sigint-early";
    try {
      const path = await writeGuide(guideId, guideContent(guideId));
      const workspace = await fixtureWorkspace();
      const proc = Bun.spawn({
        cmd: [process.execPath, "run", "scripts/dev-guides.ts", path],
        cwd: workspace.root,
        env: workspaceEnv(),
        stdout: "pipe",
        stderr: "pipe",
      });
      // Signal before the initial generate/typecheck/test pass can finish.
      await Bun.sleep(250);
      proc.kill("SIGINT");
      const exitCode = await proc.exited;
      // 0 = graceful resolve; 130 = standard SIGINT termination. Either proves the
      // process terminated promptly (no hang) once a handler exists from the start.
      expect([0, 130]).toContain(exitCode);
    } finally {
      await removeGuide(guideId);
    }
  }, 60000);

  test("exits cleanly on SIGINT after the initial pass", async () => {
    const guideId = "dev-guides-sigint";
    try {
      const path = await writeGuide(guideId, guideContent(guideId));
      const workspace = await fixtureWorkspace();
      const proc = Bun.spawn({
        cmd: [process.execPath, "run", "scripts/dev-guides.ts", path],
        cwd: workspace.root,
        env: workspaceEnv(),
        stdout: "pipe",
        stderr: "pipe",
      });

      const decoder = new TextDecoder();
      let stderr = "";
      let sawBanner = false;
      for await (const chunk of proc.stderr as unknown as AsyncIterable<Uint8Array>) {
        stderr += decoder.decode(chunk);
        if (/watching for changes/i.test(stderr)) {
          sawBanner = true;
          proc.kill("SIGINT");
          break;
        }
      }

      const exitCode = await proc.exited;
      expect(sawBanner).toBe(true);
      expect(exitCode).toBe(0);
    } finally {
      await removeGuide(guideId);
    }
  }, 60000);
});

describe.serial("dev:guides one-shot batch", () => {
  beforeAll(prepareFixtureWorkspace, 60_000);

  test("runs two green guides in one pass and leaves a third guide's output alone", async () => {
    const firstId = "dev-guides-batch-one";
    const secondId = "dev-guides-batch-two";
    const thirdId = "dev-guides-batch-third";
    try {
      const firstPath = await writeGuide(firstId, guideContent(firstId));
      const secondPath = await writeGuide(secondId, guideContent(secondId));
      await writeGuide(thirdId, guideContent(thirdId));
      const result = await runDevGuides(["--once", firstPath, secondPath], {
        seed: { guideId: thirdId, file: "marker.test.ts" },
      });

      expect(result.exitCode, [result.stdout, result.stderr].join(String.fromCharCode(10))).toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("2 pass");
      expect(result.generatedGuideIds).toContain(firstId);
      expect(result.generatedGuideIds).toContain(secondId);
      expect(result.seedSurvived).toBe(true);
    } finally {
      await removeGuide(firstId);
      await removeGuide(secondId);
      await removeGuide(thirdId);
    }
  }, 60000);

  test("an unknown second path exits 2 and names it", async () => {
    const guideId = "dev-guides-batch-known";
    try {
      const path = await writeGuide(guideId, guideContent(guideId));
      const result = await runDevGuides(["--once", path, "docs/guides/not-a-guide.mdx"]);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("no guide found at docs/guides/not-a-guide.mdx");
    } finally {
      await removeGuide(guideId);
    }
  }, 60000);
});
