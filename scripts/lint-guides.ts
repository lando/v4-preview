#!/usr/bin/env bun
import { relative, resolve } from "node:path";
import { Result } from "effect";
import type { Root } from "mdast";
import { DOCS_BASE, DOCS_SITE } from "../docs/src/lib/repository.ts";
import { type SourceLinkInventory, createSourceLinkInventory } from "../docs/src/lib/source-links.ts";
import { decodeGuideFrontmatterEither } from "../sdk/src/docs/components/index.ts";
import type { GuidePlatform } from "../sdk/src/docs/guide-frontmatter.ts";
import { formatGeneratedPaths } from "./_codegen-output.ts";
import { resolveHostGuidePlatform } from "./build-guide-scenarios.ts";
import { orphanCaseErrors, readGuideCases } from "./guides/cases.ts";
import {
  CONTAINER_COMMAND_BASELINE_PATH,
  CONTAINER_COMMAND_CODE,
  decodeContainerCommandBaseline,
} from "./guides/container-command-baseline.ts";
import { lintContainerCommandCoverage } from "./guides/container-command-lint.ts";
import type { CoverageLintDocument } from "./guides/coverage-lint-input.ts";
import { discoverGuideSources, walkSources } from "./guides/discovery.ts";
import { lintE2eDestroyVolumes } from "./guides/e2e-destroy-lint.ts";
import { lintComponentSyntax, lintEditorial } from "./guides/editorial-lint.ts";
import {
  type GuideFixtureInventoryEntry,
  buildFixtureInventory,
  lintFixtures,
} from "./guides/fixture-lint.ts";
import { type FixtureSnippet, lintFixtureSnippets } from "./guides/fixture-snippet-lint.ts";
import { lintInstallCoverage } from "./guides/install-lint.ts";
import { lintGuideLinks } from "./guides/link-lint.ts";
import {
  type GuideLintDiagnostic,
  diagnostic,
  errorDiagnostic,
  formatErrorMessage,
} from "./guides/lint-diagnostic.ts";
import { firstYaml, parseFrontmatter, processor } from "./guides/mdx.ts";
import type { GuideScenarioAst } from "./guides/model.ts";
import { parseGuideRoot, parseGuideScenarioAst } from "./guides/parser.ts";
import { buildPublicTranscript } from "./guides/public-transcript.ts";
import { checkScenarioSourceMap, checkTranscriptFrameDiscipline } from "./guides/source-map.ts";
import { renderScenarioTest } from "./guides/test-render.ts";
import { variantsOf } from "./guides/variants.ts";
import { lintYamlFences } from "./lint-guides-yaml-fence.ts";
import { lintFixtureLandofiles } from "./lint-guides-yaml-fixtures.ts";

export type { GuideFixtureInventoryEntry, GuideLintDiagnostic };
export { checkScenarioSourceMap, checkTranscriptFrameDiscipline };
export interface GuideLintResult {
  readonly diagnostics: ReadonlyArray<GuideLintDiagnostic>;
}
export interface GuideLintContentOptions {
  readonly fixtures?: ReadonlyArray<GuideFixtureInventoryEntry>;
  readonly sourceLinks?: SourceLinkInventory;
}
export interface GuideLintOptions {
  readonly guideRoot?: string;
  readonly pruneContainerCommandBaseline?: boolean;
}
const REPO_ROOT = resolve(import.meta.dirname, "..");

const lintParsed = (
  sourcePath: string,
  root: Root,
  options: GuideLintContentOptions,
  cases: GuideScenarioAst["scenarios"] = [],
): GuideLintResult & { readonly guide?: GuideScenarioAst; readonly snippets?: readonly FixtureSnippet[] } => {
  try {
    const diagnostics: GuideLintDiagnostic[] = [];
    const yamlNode = root.children?.find((node) => node.type === "yaml") ?? root;
    let frontmatter: Record<string, unknown>;
    try {
      frontmatter = parseFrontmatter(sourcePath, firstYaml(root));
    } catch (error) {
      return {
        diagnostics: [
          diagnostic(
            sourcePath,
            yamlNode,
            "guide.frontmatter",
            `Invalid frontmatter: ${formatErrorMessage(error)}`,
          ),
        ],
      };
    }
    const { diataxis: _diataxis, ...schemaFrontmatter } = frontmatter;
    const decoded = decodeGuideFrontmatterEither(schemaFrontmatter);
    if (Result.isFailure(decoded))
      diagnostics.push(
        diagnostic(
          sourcePath,
          yamlNode,
          "guide.frontmatter",
          `Invalid frontmatter: ${formatErrorMessage(decoded.failure)}`,
        ),
      );
    diagnostics.push(
      ...lintComponentSyntax(sourcePath, root),
      ...lintEditorial(sourcePath, root, frontmatter),
    );
    lintYamlFences(sourcePath, root, diagnostics);
    const fixtureLint = lintFixtures(sourcePath, root, { frontmatter, fixtures: options.fixtures ?? [] });
    diagnostics.push(...fixtureLint.diagnostics);
    const canParseGuide = diagnostics.length === 0;
    if (options.sourceLinks !== undefined)
      diagnostics.push(...lintGuideLinks(sourcePath, root, options.sourceLinks));
    if (canParseGuide) {
      const guide = parseGuideRoot(sourcePath, root, { cases });
      diagnostics.push(...lintE2eDestroyVolumes(guide));
      return { diagnostics, guide, snippets: fixtureLint.snippets };
    }
    return Result.isSuccess(decoded) ? { diagnostics, snippets: fixtureLint.snippets } : { diagnostics };
  } catch (error) {
    return { diagnostics: [errorDiagnostic(sourcePath, error)] };
  }
};
export const lintGuideContent = (
  sourcePath: string,
  content: string,
  options: GuideLintContentOptions = {},
): GuideLintResult => {
  try {
    return { diagnostics: lintParsed(sourcePath, processor.parse(content), options).diagnostics };
  } catch (error) {
    return { diagnostics: [errorDiagnostic(sourcePath, error)] };
  }
};
const lintResolvedTranscripts = (guide: GuideScenarioAst, hostPlatform: GuidePlatform): GuideLintResult => {
  const diagnostics: GuideLintDiagnostic[] = [];
  for (const scenario of guide.scenarios)
    for (const variant of variantsOf(guide)) {
      const transcript = buildPublicTranscript(guide, scenario, variant);
      if (transcript !== undefined)
        diagnostics.push(...checkTranscriptFrameDiscipline(scenario, transcript.frames, guide.sourcePath));
      diagnostics.push(
        ...checkScenarioSourceMap(
          renderScenarioTest(guide, scenario, variant, hostPlatform),
          scenario.caseSource?.path ?? guide.sourcePath,
          scenario.line,
        ),
      );
    }
  return { diagnostics };
};
export const lintGuideTranscripts = (
  sourcePath: string,
  content: string,
  hostPlatform: GuidePlatform = resolveHostGuidePlatform(),
): GuideLintResult => {
  try {
    return lintResolvedTranscripts(parseGuideScenarioAst(sourcePath, content), hostPlatform);
  } catch (error) {
    return { diagnostics: [errorDiagnostic(sourcePath, error)] };
  }
};
const discoverLintFiles = async (
  root: string,
  guideRoot: string | undefined,
): Promise<ReadonlyArray<string>> => {
  if (guideRoot === undefined) return discoverGuideSources(root);
  return walkSources(root, relative(root, resolve(root, guideRoot)).split("\\").join("/"));
};
export const lintGuides = async (
  root = REPO_ROOT,
  options: GuideLintOptions = {},
): Promise<GuideLintResult> => {
  const diagnostics: GuideLintDiagnostic[] = [];
  const documents: CoverageLintDocument[] = [];
  const unchecked = new Set<string>();
  // The per-file parser below owns malformed-frontmatter diagnostics and continuation.
  const sourceLinks = await createSourceLinkInventory(root, DOCS_BASE, DOCS_SITE, {
    skipInvalidFrontmatter: true,
  });
  const sources = await discoverLintFiles(root, options.guideRoot);
  for (const error of orphanCaseErrors(sources)) diagnostics.push(errorDiagnostic(error.sourcePath, error));
  for (const sourcePath of sources.filter((path) => path.endsWith(".mdx"))) {
    const content = await Bun.file(resolve(root, sourcePath)).text();
    let mdx: Root;
    let frontmatter: Record<string, unknown> = {};
    try {
      mdx = processor.parse(content);
      frontmatter = parseFrontmatter(sourcePath, firstYaml(mdx));
    } catch (error) {
      diagnostics.push(errorDiagnostic(sourcePath, error));
      unchecked.add(sourcePath);
      continue;
    }
    const fixtures =
      typeof frontmatter.id === "string"
        ? await buildFixtureInventory(root, frontmatter.id, options.guideRoot)
        : [];
    const cases = await readGuideCases(root, sourcePath).catch((error) => {
      diagnostics.push(errorDiagnostic(sourcePath, error));
      return [];
    });
    const result = lintParsed(sourcePath, mdx, { fixtures, sourceLinks }, cases);
    documents.push({
      sourcePath,
      root: mdx,
      content,
      ...(result.guide === undefined ? {} : { guide: result.guide }),
    });
    if (result.guide === undefined) unchecked.add(sourcePath);
    diagnostics.push(...result.diagnostics);
    diagnostics.push(
      ...(await lintFixtureSnippets(root, sourcePath, { snippets: result.snippets ?? [], fixtures })),
    );
    await lintFixtureLandofiles(root, fixtures, diagnostics);
    if (result.guide !== undefined)
      diagnostics.push(...lintResolvedTranscripts(result.guide, resolveHostGuidePlatform()).diagnostics);
  }
  diagnostics.push(...lintInstallCoverage(documents));
  const baselineFile = Bun.file(resolve(root, CONTAINER_COMMAND_BASELINE_PATH));
  try {
    const baseline = decodeContainerCommandBaseline(
      (await baselineFile.exists()) ? await baselineFile.json() : {},
    );
    const coverage = lintContainerCommandCoverage(documents, baseline, {
      fullScan: options.guideRoot === undefined,
      unchecked,
    });
    diagnostics.push(...coverage.diagnostics);
    if (options.pruneContainerCommandBaseline && coverage.stale.length > 0)
      await Bun.write(baselineFile, `${JSON.stringify(coverage.retained, null, 2)}\n`);
    else diagnostics.push(...coverage.stale);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    diagnostics.push({
      sourcePath: CONTAINER_COMMAND_BASELINE_PATH,
      line: 1,
      column: 1,
      code: CONTAINER_COMMAND_CODE,
      message: `Could not read or prune the container command baseline: ${error.message}`,
    });
  }
  return { diagnostics };
};
export const formatGuideLintDiagnostic = (entry: GuideLintDiagnostic): string =>
  `${entry.sourcePath}:${entry.line}:${entry.column}: ${entry.code}: ${entry.message}`;
if (import.meta.main) {
  const guideRoot = process.env.GUIDES_DIR_OVERRIDE;
  const prune = process.argv.includes("--prune-container-command-baseline");
  const result = await lintGuides(REPO_ROOT, {
    ...(guideRoot === undefined || guideRoot.trim() === "" ? {} : { guideRoot }),
    pruneContainerCommandBaseline: prune,
  });
  if (prune) await formatGeneratedPaths([resolve(REPO_ROOT, CONTAINER_COMMAND_BASELINE_PATH)]);
  if (result.diagnostics.length === 0) process.stdout.write("Guide lint passed.\n");
  else {
    process.stderr.write(`${result.diagnostics.map(formatGuideLintDiagnostic).join("\n")}\n`);
    process.exitCode = 1;
  }
}
