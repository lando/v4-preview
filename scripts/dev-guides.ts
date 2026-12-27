#!/usr/bin/env bun
import { type FSWatcher, watch } from "node:fs";
import { readdir } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { buildGuideScenarioAst } from "./build-guide-scenarios.ts";
import {
  dirExists,
  isShuttingDown,
  onShutdown,
  pruneOrphanGeneratedGuides,
  requestShutdown,
  runIteration,
} from "./guides/dev-guides-pipeline.ts";
import {
  type AffectedGuidesContext,
  computeAffectedGuides,
  normalize,
  parseDevGuidesArgs,
  scenarioGuideIds,
  scenarioTargets,
  uniqueSorted,
} from "./guides/dev-guides-selection.ts";
import { isRecipeGuideSource, pagePathFor, recipeGuideRoot } from "./guides/discovery.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const GENERATOR_PATH = resolve(import.meta.dirname, "build-guide-scenarios.ts");
const GUIDE_ROOT = "docs/guides";
const RECIPE_ROOT = resolve(REPO_ROOT, recipeGuideRoot);
const DEBOUNCE_MS = 150;

const pluginSrcRoots = async (): Promise<readonly string[]> => {
  const roots: string[] = [];
  let entries: readonly string[] = [];
  try {
    entries = await readdir(resolve(REPO_ROOT, "plugins"));
  } catch {
    return roots;
  }
  for (const entry of entries) {
    const src = resolve(REPO_ROOT, "plugins", entry, "src");
    if (await dirExists(src)) roots.push(src);
  }
  return roots;
};

const buildGuideIndex = async (): Promise<AffectedGuidesContext> => {
  const asts = await buildGuideScenarioAst(REPO_ROOT);
  const guidePathToId = new Map<string, string>();
  for (const guide of asts) {
    guidePathToId.set(normalize(guide.sourcePath), guide.frontmatter.id);
    const companion = guide.scenarios.find((scenario) => scenario.caseSource)?.caseSource;
    if (companion) guidePathToId.set(companion.path, guide.frontmatter.id);
  }
  return {
    allGuideIds: scenarioGuideIds(asts),
    guidePathToId,
  };
};

const writeError = (prefix: string, error: unknown): void => {
  const detail = error instanceof Error ? error.stack || error.message : JSON.stringify(error, null, 2);
  process.stderr.write(`${prefix}: ${detail ?? String(error)}\n`);
};

const resolvePinnedGuideIds = (
  index: AffectedGuidesContext,
  guidePaths: readonly string[],
): { readonly ids?: readonly string[] } | { readonly missing: string } => {
  const ids: string[] = [];
  for (const guidePath of guidePaths) {
    const id = index.guidePathToId.get(guidePath);
    if (id === undefined) return { missing: guidePath };
    ids.push(id);
  }
  return ids.length === 0 ? {} : { ids: uniqueSorted(ids) };
};

const main = async (): Promise<void> => {
  process.once("SIGINT", requestShutdown);
  process.once("SIGTERM", requestShutdown);

  const options = parseDevGuidesArgs(Bun.argv.slice(2));
  const loadIndex = () =>
    buildGuideIndex().catch((error) => {
      writeError("dev:guides: failed to build guide index", error);
      return undefined;
    });
  let index = await loadIndex();
  let initialCode = 1;
  if (index) {
    await pruneOrphanGeneratedGuides(new Set(index.allGuideIds));

    const pinned = resolvePinnedGuideIds(index, options.guidePaths);
    if ("missing" in pinned) {
      process.stderr.write(`dev:guides: no guide found at ${pinned.missing}\n`);
      process.exitCode = 2;
      return;
    }

    const initialIds = pinned.ids ?? index.allGuideIds;
    const initialIsAll = pinned.ids === undefined;
    initialCode = await runIteration(initialIds, initialIsAll);
  }

  if (options.once) {
    process.exitCode = initialCode;
    return;
  }

  if (isShuttingDown()) return;

  const watchedRoots: string[] = [
    resolve(REPO_ROOT, GUIDE_ROOT),
    RECIPE_ROOT,
    resolve(REPO_ROOT, "core/src"),
    resolve(REPO_ROOT, "engine/src"),
    resolve(REPO_ROOT, "sdk/src"),
    ...(await pluginSrcRoots()),
  ];
  const watchers: FSWatcher[] = [];
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  const flush = async (): Promise<void> => {
    if (running || isShuttingDown()) return;
    if (pending.size === 0) return;
    running = true;
    // A failed parse leaves the index stale until a new filesystem event arrives.
    const recover = index === undefined;
    const changed = [...pending];
    pending.clear();
    try {
      index = await loadIndex();
      if (!index || isShuttingDown()) return;
      await pruneOrphanGeneratedGuides(new Set(index.allGuideIds));
      if (isShuttingDown()) return;
      const guidePath = options.guidePaths[0];
      const singleGuideId =
        guidePath === undefined ? undefined : index.guidePathToId.get(pagePathFor(guidePath));
      if (guidePath !== undefined && singleGuideId === undefined) {
        index = undefined;
        process.stderr.write(`dev:guides: no guide found at ${guidePath}\n`);
        return;
      }
      const ctx: AffectedGuidesContext = singleGuideId === undefined ? index : { ...index, singleGuideId };
      const affected =
        recover && singleGuideId === undefined
          ? index.allGuideIds
          : uniqueSorted(changed.flatMap((path) => computeAffectedGuides(path, ctx)));
      const targets = scenarioTargets(affected, ctx);
      const isAll = singleGuideId === undefined && targets.length === index.allGuideIds.length;
      if (isShuttingDown()) return;
      await runIteration(targets, isAll, affected);
    } finally {
      running = false;
      if (!isShuttingDown() && pending.size > 0) schedule();
    }
  };

  const schedule = (): void => {
    if (isShuttingDown()) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      void flush();
    }, DEBOUNCE_MS);
  };

  const isEditorNoise = (basename: string): boolean =>
    basename.endsWith("~") || /\.sw[a-z]$/.test(basename) || basename === "4913";

  const onChange = (baseDir: string, filename: string | null): void => {
    if (isShuttingDown()) return;
    if (filename === null) {
      pending.add(normalize(relative(REPO_ROOT, baseDir)));
      schedule();
      return;
    }
    const basename = filename.split("/").pop() ?? filename;
    if (isEditorNoise(basename)) return;
    const path = normalize(relative(REPO_ROOT, resolve(baseDir, filename)));
    if (baseDir === RECIPE_ROOT && !isRecipeGuideSource(path)) return;
    pending.add(path);
    schedule();
  };

  for (const root of watchedRoots) {
    if (!(await dirExists(root))) continue;
    watchers.push(watch(root, { recursive: true }, (_event, filename) => onChange(root, filename)));
  }
  watchers.push(
    watch(GENERATOR_PATH, () => {
      if (isShuttingDown()) return;
      pending.add(normalize(relative(REPO_ROOT, GENERATOR_PATH)));
      schedule();
    }),
  );

  process.stderr.write("dev:guides watching for changes (Ctrl-C to exit)\n");

  await new Promise<void>((resolveExit) => {
    if (isShuttingDown()) {
      resolveExit();
      return;
    }
    onShutdown(() => {
      if (timer !== undefined) clearTimeout(timer);
      for (const watcher of watchers) watcher.close();
      resolveExit();
    });
  });
};

if (import.meta.main) await main();
