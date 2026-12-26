/**
 * Fixture-tree Landofile discovery and validation for lint-guides.
 * `.lando.yml` → full authoring shape; `.lando.*.yml` → fragment (never skip).
 */
import { readdir } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

import { expectInvalidMarkers } from "./guides/fixture-marker.ts";
import type { GuideFixtureInventoryEntry, GuideLintDiagnostic } from "./lint-guides.ts";
import { lintYamlDocument } from "./lint-guides-yaml-fence.ts";

const FIXTURE_FULL_NAMES = new Set([".lando.yml", ".lando.yaml"]);
const FIXTURE_FRAGMENT_PATTERN = /^\.lando\..+\.ya?ml$/i;
const FIXTURE_SKIP_PATTERN = /^\.lando\.ts$/i;

export type FixtureLandofileForm = "full" | "fragment";

export const classifyFixtureLandofileName = (basename: string): FixtureLandofileForm | "skip" | undefined => {
  if (FIXTURE_SKIP_PATTERN.test(basename)) return "skip";
  if (FIXTURE_FULL_NAMES.has(basename)) return "full";
  if (FIXTURE_FRAGMENT_PATTERN.test(basename)) return "fragment";
  return undefined;
};

export const collectGuideYamlFiles = async (absoluteDir: string, relativeDir: string) => {
  const found: string[] = [];
  const walk = async (abs: string, rel: string): Promise<void> => {
    const entries = await readdir(abs, { encoding: "utf8", withFileTypes: true });
    for (const entry of entries) {
      const childAbs = resolve(abs, entry.name);
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(childAbs, childRel);
        continue;
      }
      if (entry.isFile() && /\.ya?ml$/iu.test(entry.name)) found.push(childRel);
    }
  };
  await walk(absoluteDir, relativeDir);
  return found;
};

/** Validate one Landofile text, or that it still fails when it carries the expect-invalid marker. */
export const lintLandofileText = (
  {
    sourcePath,
    content,
    form,
    cwd,
  }: {
    readonly sourcePath: string;
    readonly content: string;
    readonly form: FixtureLandofileForm;
    readonly cwd: string;
  },
  diagnostics: Array<GuideLintDiagnostic>,
): void => {
  const markers = expectInvalidMarkers(content);
  for (const marker of markers) {
    if (marker.stage === "app-lint" && form !== "full")
      diagnostics.push({
        sourcePath,
        line: marker.line,
        column: 1,
        code: "guide.fixture.landofile-marker-scope",
        message: "An app:config:lint expectation requires a complete Landofile.",
      });
    if (marker.line === 1) continue;
    diagnostics.push({
      sourcePath,
      line: marker.line,
      column: 1,
      code: "guide.fixture.landofile-marker-placement",
      message: "Put the expect-invalid marker on the first line of the fixture.",
    });
  }
  const findings: GuideLintDiagnostic[] = [];
  lintYamlDocument({
    sourcePath,
    content,
    cwd,
    // Synthetic fence at line 0 so content line N maps to file line N.
    fence: { type: "code", position: { start: { line: 0, column: 1 } } },
    formOverride: form,
    code: "guide.fixture.landofile-invalid",
    parseCode: "guide.fixture.landofile-invalid",
    diagnostics: findings,
  });
  const schemaMarkers = markers.filter((marker) => marker.stage === "schema");
  if (schemaMarkers.length === 0) diagnostics.push(...findings);
  else if (findings.length === 0)
    for (const marker of schemaMarkers)
      diagnostics.push({
        sourcePath,
        line: marker.line,
        column: 1,
        code: "guide.fixture.landofile-unexpected-valid",
        message: `Fixture marked expect-invalid decoded successfully: ${marker.reason}. Remove the marker or restore the intended invalid input.`,
      });
};

/**
 * Validate every `.lando.yml` (full) and `.lando.*.yml` (fragment) under fixture
 * inventory directories. Emits `guide.fixture.landofile-invalid`.
 * App lint expectations don't waive schema checks; they are verified by the fixture parity suite.
 */
export const lintFixtureLandofiles = async (
  repoRoot: string,
  fixtures: ReadonlyArray<GuideFixtureInventoryEntry>,
  diagnostics: Array<GuideLintDiagnostic>,
): Promise<void> => {
  for (const entry of fixtures) {
    if (entry.kind !== "directory") continue;
    const absoluteDir = resolve(repoRoot, entry.sourcePath);
    const files = await collectGuideYamlFiles(absoluteDir, entry.sourcePath);
    for (const relativePath of files) {
      const form = classifyFixtureLandofileName(basename(relativePath));
      if (form === undefined || form === "skip") continue;
      const absolutePath = resolve(repoRoot, relativePath);
      const content = await Bun.file(absolutePath).text();
      lintLandofileText({ sourcePath: relativePath, content, form, cwd: dirname(absolutePath) }, diagnostics);
    }
  }
};
