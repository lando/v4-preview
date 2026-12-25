import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { firstGuideFixture, guideFixtureRoots } from "../../core/src/docs/guide-compiler/fixtures.ts";
import type { GuideScenarioAst } from "./model.ts";
import { scenarioBodySteps } from "./variants.ts";

/** Shared fixtures named by declarations without a local fixture of the same name. */
export const sharedFixtureRootsFor = async (
  root: string,
  guide: GuideScenarioAst,
): Promise<readonly string[]> => {
  const names = new Set<string>();
  for (const scenario of guide.scenarios) {
    for (const step of scenarioBodySteps(scenario)) {
      for (const component of step.components) {
        if (component.kind === "UseFixture") names.add(component.props.name);
      }
    }
  }
  if (names.size === 0) return [];
  const roots = guideFixtureRoots(guide.frontmatter.id);
  let localNames: readonly string[];
  try {
    localNames = await readdir(resolve(root, roots[0].dir));
  } catch (cause) {
    if (cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT")
      localNames = [];
    else throw cause;
  }
  const local = new Set(localNames);
  // Keep roots even when their last file was deleted: selection matches the
  // changed filename, not just files that remain in the working tree.
  return [...names].sort().flatMap((name) => {
    const entries = roots
      .filter((root) => root.scope === "shared" || local.has(name))
      .map((root) => ({ name, ...root }));
    const source = firstGuideFixture(name, entries);
    return source?.scope === "shared" ? [`${source.dir}/${name}/`] : [];
  });
};
