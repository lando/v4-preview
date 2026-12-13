#!/usr/bin/env bun
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { NotImplementedError } from "../sdk/src/errors/index.ts";
import {
  type GuideScenarioAst,
  buildGuideScenarioAst,
  emitGuideScenarioTests,
  emitPublicTranscripts,
  generatedScenarioPath,
  resolveGeneratedGuideTestRoot,
  resolveHostGuidePlatform,
  variantsOf,
} from "./build-guide-scenarios.ts";
import { runGuideTests, writeMapped } from "./guides/dev-guides-pipeline.ts";
import { scenarioDisposition } from "./guides/disposition.ts";
import { parseSourceHeader } from "./guides/source-map.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const GENERATED_ROOT = resolveGeneratedGuideTestRoot();

interface DocsScenarioOptions {
  readonly guideId: string;
  readonly scenarioId?: string;
  readonly keep: boolean;
  readonly debug: boolean;
  readonly explain: boolean;
}

const deferredFlags = new Set(["--variant", "--step", "--fixture", "--update-transcript"]);

const usage = "bun run docs:scenario <guideId> [--scenario <id>]";

const deferredFlagError = (flag: string): NotImplementedError =>
  new NotImplementedError({
    message: `${flag} is not implemented for docs:scenario.`,
    commandId: "docs:scenario",
    remediation: `${flag} is not supported.`,
  });

const formatError = (error: unknown): string => {
  if (error instanceof NotImplementedError) {
    return [
      `code: ${error._tag}`,
      error.message,
      `commandId: ${error.commandId}`,
      `remediation: ${error.remediation}`,
    ].join("\n");
  }
  return error instanceof Error ? error.message : String(error);
};

const parseArgs = (args: ReadonlyArray<string>): DocsScenarioOptions => {
  const [guideId, ...rest] = args;
  if (guideId === undefined || guideId.startsWith("--")) {
    throw Object.assign(new Error(usage), { exitCode: 2 });
  }

  const options: { guideId: string; scenarioId?: string; keep: boolean; debug: boolean; explain: boolean } = {
    guideId,
    keep: false,
    debug: false,
    explain: false,
  };

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === undefined) continue;
    const flag = arg.split("=", 1)[0] ?? arg;
    if (deferredFlags.has(flag)) throw deferredFlagError(flag);
    if (arg === "--keep") {
      options.keep = true;
      continue;
    }
    if (arg === "--debug") {
      options.debug = true;
      continue;
    }
    if (arg === "--explain") {
      options.explain = true;
      continue;
    }
    if (arg === "--scenario") {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--scenario requires an id");
      options.scenarioId = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--scenario=")) {
      options.scenarioId = arg.slice("--scenario=".length);
      continue;
    }
    if (arg.startsWith("--")) throw deferredFlagError(flag);
    throw new Error(`Unexpected argument: ${arg}`);
  }

  return options;
};

const planLines = (guide: GuideScenarioAst): ReadonlyArray<string> => {
  return guide.scenarios.flatMap((scenario) => [
    `Guide: ${guide.frontmatter.id}`,
    `Scenario: ${scenario.id}`,
    `Render: ${scenario.render}`,
    `Source: ${scenario.caseSource?.path ?? guide.sourcePath}:${scenario.line}`,
    ...scenario.steps.map((step) => {
      const components = step.components.map((component) => component.kind).join(", ");
      return `Step: ${step.stepName} (${components})`;
    }),
  ]);
};

const debugLines = async (
  guide: GuideScenarioAst,
  targets: readonly string[],
): Promise<readonly string[]> => {
  const lines: string[] = [];
  for (const generatedPath of targets) {
    const content = await readFile(resolve(REPO_ROOT, generatedPath), "utf8");
    lines.push(`Generated: ${generatedPath}`);
    lines.push(
      `Source map: ${content
        .split("\n")
        .map(parseSourceHeader)
        .filter((header) => header !== undefined)
        .map(({ path, line }) => `${path}:${line}`)
        .join(", ")}`,
    );
  }
  for (const scenario of guide.scenarios) {
    for (const step of scenario.steps) {
      for (const component of step.components) {
        if (component.kind === "Variable") {
          lines.push(
            `Variable: ${component.props.name} value=${component.props.value} display=${component.props.display ?? ""}`,
          );
        }
        if (component.kind === "UseFixture") {
          lines.push(`Fixture: ${component.props.name} -> <testDir>/${component.props.name}`);
        }
      }
    }
  }
  return lines;
};

const main = async (): Promise<void> => {
  try {
    const options = parseArgs(Bun.argv.slice(2));
    const [guide] = await buildGuideScenarioAst(REPO_ROOT, { onlyGuides: [options.guideId] });
    if (!guide) throw new Error(`Guide not found: ${options.guideId}`);
    const scenarios = guide.scenarios.filter(
      (s) => options.scenarioId === undefined || s.id === options.scenarioId,
    );
    if (!scenarios.length)
      throw new Error(
        options.scenarioId === undefined
          ? `Guide ${options.guideId} has no scenarios.`
          : `Scenario not found: ${options.guideId}:${options.scenarioId}. Available: ${guide.scenarios.map((s) => s.id).join(", ")}`,
      );
    const selected = { ...guide, scenarios };
    if (options.explain) {
      process.stdout.write(`${planLines(selected).join("\n")}\n`);
      return;
    }
    const host = resolveHostGuidePlatform();
    const variants = variantsOf(guide);
    const dispositions = scenarios.flatMap((scenario) =>
      variants.map((variant) => scenarioDisposition(guide, scenario, variant, host)),
    );
    const runnable = dispositions.filter((d) => !d.skip);
    if (runnable.length === 0) {
      const reasons = [...new Set(dispositions.map((d) => d.skip?.reason))].join(", ");
      throw new Error(`No scenarios ran. All selected variants are skipped. ${reasons}`);
    }
    const includesE2e = runnable.some((d) => d.layer === "e2e");
    if (process.env.LANDO_GUIDE_E2E !== "1" && runnable.every((d) => d.layer === "e2e"))
      throw new Error(
        "No scenarios ran. E2e cases require explicit LANDO_GUIDE_E2E=1 with LANDO_SCENARIO_E2E_BINARY and LANDO_TEST_PODMAN_SOCKET.",
      );

    const clear = { clearGuideIds: [guide.frontmatter.id] };
    await emitGuideScenarioTests([guide], REPO_ROOT, GENERATED_ROOT, clear);
    await emitPublicTranscripts([guide], REPO_ROOT, undefined, clear);
    const targets = scenarios.flatMap((scenario) =>
      variants.map((variant) =>
        generatedScenarioPath(guide.frontmatter.id, scenario.id, variant, GENERATED_ROOT),
      ),
    );
    if (options.debug) process.stdout.write(`${(await debugLines(selected, targets)).join("\n")}\n`);

    const env = options.keep
      ? { ...process.env, KEEP_SCENARIO_DIRS: "1", LANDO_DOCS_SCENARIO_KEEP: "1" }
      : process.env;
    const test = await runGuideTests(targets, env, includesE2e);
    writeMapped(test);
    process.exitCode = test.exitCode;
  } catch (error) {
    process.stderr.write(`${formatError(error)}\n`);
    process.exitCode =
      typeof (error as { exitCode?: unknown }).exitCode === "number"
        ? (error as { exitCode: number }).exitCode
        : 1;
  }
};

await main();
