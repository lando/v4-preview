import { ROOT_ENV_VARIABLES, envOverlay } from "@lando/paths/overlay";
import { semanticError } from "./diagnostic.ts";
import type { GuideScenarioNode, ParsedGuide } from "./model.ts";
import { scenarioBodySteps } from "./variants.ts";

// Windows environment names are case-insensitive, so every comparison uses the upper-case spelling.
const PROCESS_BASICS = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", "WINDIR"]);
const HARNESS_PREFIXES = ["LANDO_SCENARIO_", "LANDO_TEST_", "LANDO_GUIDE_"] as const;

const relocatesRoot = (name: string): boolean =>
  Object.keys(envOverlay({ [name]: "root" })).some((key) => Object.hasOwn(ROOT_ENV_VARIABLES, key));

const runnerOwnsEnv = (key: string): boolean => {
  const name = key.toUpperCase();
  return (
    PROCESS_BASICS.has(name) ||
    HARNESS_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    relocatesRoot(name)
  );
};

/** A reader cannot see a step's env, so only hidden steps and test-only scenarios may set it. */
export const validateStepEnv = (guide: ParsedGuide, scenario: GuideScenarioNode): void => {
  for (const step of scenarioBodySteps(scenario))
    for (const component of step.components) {
      if (component.kind !== "Run" && component.kind !== "Verify") continue;
      const env = "env" in component.props ? component.props.env : undefined;
      if (env === undefined) continue;
      const site = { line: component.line, component: component.kind, prop: "env" };
      const seen = new Set<string>();
      for (const key of Object.keys(env)) {
        if (runnerOwnsEnv(key))
          semanticError(guide, scenario, { ...site, code: "guide.env.refused", name: key });
        if (seen.has(key.toUpperCase()))
          semanticError(guide, scenario, { ...site, code: "guide.env.duplicate", name: key });
        seen.add(key.toUpperCase());
      }
      if (scenario.render && !step.hidden)
        semanticError(guide, scenario, {
          ...site,
          code: "guide.env.visible",
          name: Object.keys(env).join(","),
        });
    }
};
