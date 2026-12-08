import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { guideFixturesRoot } from "./discovery.ts";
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
  let localNames: readonly string[];
  try {
    localNames = await readdir(resolve(root, guideFixturesRoot(guide.frontmatter.id)));
  } catch (cause) {
    if (cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT")
      localNames = [];
    else throw cause;
  }
  const shadowed = new Set(localNames);
  // Keep roots even when their last file was deleted: selection matches the
  // changed filename, not just files that remain in the working tree.
  return [...names]
    .filter((name) => !shadowed.has(name))
    .sort()
    .map((name) => `docs/guides/fixtures/${name}/`);
};
