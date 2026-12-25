import { join } from "node:path";
import type { ExpectedSkip } from "./ci-skip-report-data.ts";
import type { MatrixTestCheck, TestInventoryEntry, TestOwnershipIssue } from "./test-ownership.ts";
import { isIntegrationTest, normalizeTestPath, resolveTestSelection } from "./test-selection-files.ts";
import type { ContributorTestPreset, TestSelection } from "./test-selections.ts";
import { checkWorkflowBindings } from "./test-workflow-bindings.ts";

export const checkInventoryOwnership = async (input: {
  readonly entries: readonly TestInventoryEntry[];
  readonly unknown: readonly string[];
  readonly files: readonly string[];
  readonly selections: readonly TestSelection[];
  readonly presets: readonly ContributorTestPreset[];
  readonly manual: Readonly<Record<string, string>>;
  readonly expectedSkips: readonly ExpectedSkip[];
  readonly checks: readonly MatrixTestCheck[];
  readonly root: string;
  readonly workflowRoot: string;
}): Promise<readonly TestOwnershipIssue[]> => {
  const issues: TestOwnershipIssue[] = [];
  const unknown = new Set(input.unknown);
  for (const entry of input.entries) {
    if (unknown.has(entry.path))
      issues.push({
        code: "UNKNOWN_LOCATION",
        paths: [entry.path],
        remediation:
          "Move the test into a workspace test/ tree or scripts/, or register its workspace in package.json; see scripts/test-ownership.ts.",
      });
    else if (entry.owners.length === 0)
      issues.push({
        code: "UNOWNED",
        paths: [entry.path],
        remediation:
          "Needs live prerequisites: add to a selection in scripts/test-selections.ts and run it from the declared job in .github/workflows/. Needs none: rename to *.test.ts. Intentional gap: add MANUAL_TESTS with prerequisites in scripts/test-ownership.ts.",
      });
    if (entry.path in input.manual && entry.owners.some((owner) => owner !== "manual"))
      issues.push({
        code: "MANUAL_SELECTED",
        paths: [entry.path],
        remediation: "Remove the selected test from MANUAL_TESTS in scripts/test-ownership.ts.",
      });
  }
  const discovered = input.files.filter((path) => !unknown.has(path));
  for (const selection of [...input.selections, ...input.presets]) {
    for (const selector of selection.paths) {
      if (resolveTestSelection({ ...selection, paths: [selector] }, discovered).length === 0)
        issues.push({
          code: "STALE_SELECTOR",
          paths: [selection.id, selector],
          remediation: "Fix or remove the unmatched selector in scripts/test-selections.ts.",
        });
    }
  }
  const prerequisiteFreeOwners = new Set([
    "unit",
    ...input.selections
      .filter((selection) => selection.needs === undefined && !selection.usesInheritedLivePodmanRoots)
      .map((selection) => selection.id),
  ]);
  const presetEligible = new Set(
    input.entries
      .filter(
        (entry) =>
          !isIntegrationTest(entry.path) && entry.owners.some((owner) => prerequisiteFreeOwners.has(owner)),
      )
      .map((entry) => entry.path),
  );
  for (const preset of input.presets) {
    for (const path of resolveTestSelection(preset, discovered)) {
      if (!presetEligible.has(path))
        issues.push({
          code: "PRESET_FILE",
          paths: [preset.id, path],
          remediation: "A contributor preset may only run prerequisite-free tests already owned by CI.",
        });
    }
  }
  const files = new Set(input.files);
  for (const check of input.checks) {
    const args = check.command.slice(check.command.indexOf("test") + 1);
    const flag = args.indexOf("--test-name-pattern");
    const paths = args.filter((arg) => arg.startsWith("./")).map(normalizeTestPath);
    for (const path of paths) {
      const pattern = flag === -1 ? undefined : args[flag + 1];
      const stale = !files.has(path)
        ? path
        : pattern !== undefined && !(await Bun.file(join(input.root, path)).text()).includes(pattern)
          ? pattern
          : undefined;
      if (stale !== undefined)
        issues.push({
          code: "STALE_SELECTOR",
          paths: [check.id, stale],
          remediation: "Fix the test file or test name in scripts/provider-matrix-plan.ts.",
        });
    }
  }
  for (const path of Object.keys(input.manual)) {
    if (!files.has(path))
      issues.push({
        code: "MANUAL_STALE",
        paths: [path],
        remediation: "Remove the missing test from MANUAL_TESTS in scripts/test-ownership.ts.",
      });
  }
  const expectedSkipFiles = new Set<string>();
  for (const entry of input.expectedSkips) {
    if (files.has(entry.file) || expectedSkipFiles.has(entry.file)) continue;
    expectedSkipFiles.add(entry.file);
    issues.push({
      code: "EXPECTED_SKIPS_STALE",
      paths: [entry.file],
      remediation: "Remove the missing test from EXPECTED_SKIPS in scripts/test-ownership.ts.",
    });
  }
  issues.push(...(await checkWorkflowBindings(input.workflowRoot, input)));
  return issues.sort(
    (a, b) => a.code.localeCompare(b.code) || a.paths.join("\0").localeCompare(b.paths.join("\0")),
  );
};
