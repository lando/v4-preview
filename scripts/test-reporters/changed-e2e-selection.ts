import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveHostGuidePlatform } from "../build-guide-scenarios.ts";
import { GitChangeError, discoverChanges } from "../git-changes.ts";
import { selectAffectedGuides } from "../guides/affected-guides.ts";
import { planChangedE2eAdmission } from "../guides/changed-e2e-admission.ts";
import type { HomeGuideEntry } from "../guides/home-guide-registry.ts";

export const INCLUDE_CHANGED_FLAG = "--include-changed";
export const INCLUDE_DEFERRED_FLAG = "--include-deferred";

export interface ExpandGuideSelectionOptions {
  readonly onNotice?: (line: string) => void;
  readonly maxChangedE2e?: number;
  /** Test seam: forwarded to `selectAffectedGuides`. */
  readonly entries?: readonly HomeGuideEntry[];
}

interface ChangedNonSmokeE2eResult {
  readonly files: readonly string[];
  readonly weights: ReadonlyMap<string, number>;
}

export const collectChangedNonSmokeE2eFiles = async (
  input: {
    readonly root: string;
    readonly smokeFiles: readonly string[];
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly reportDeferrals: boolean;
    readonly includeDeferred: boolean;
  },
  options: ExpandGuideSelectionOptions,
): Promise<ChangedNonSmokeE2eResult> => {
  const { root, smokeFiles, env, reportDeferrals, includeDeferred } = input;
  const empty: ChangedNonSmokeE2eResult = { files: [], weights: new Map() };
  const base = env.CI_BASE_SHA?.trim() ?? "";
  const head = env.CI_HEAD_SHA?.trim() ?? "";
  if (base === "" && head === "") return empty;
  if (base === "" || head === "") {
    throw new Error(`${INCLUDE_CHANGED_FLAG} requires both CI_BASE_SHA and CI_HEAD_SHA, or neither.`);
  }
  let changed: Awaited<ReturnType<typeof discoverChanges>>;
  try {
    changed = await discoverChanges(root, { kind: "commits", base, head });
  } catch (error) {
    if (!(error instanceof GitChangeError)) throw error;
    const unavailableHistory =
      error.exitCode === 1 &&
      !/not a git repository/i.test(error.stderr) &&
      (error.command.startsWith("git rev-parse ") || error.command.startsWith("git merge-base "));
    if (unavailableHistory) {
      if (reportDeferrals) {
        options.onNotice?.(
          `::warning title=guide-e2e-changed::Could not resolve diff between CI_BASE_SHA and CI_HEAD_SHA (${error.command} exited ${error.exitCode}); running @smoke scenarios only.`,
        );
      }
      return empty;
    }
    throw new GitChangeError({
      message: error.message,
      command: error.command,
      exitCode: error.exitCode,
      stderr: error.stderr,
      remediation:
        "Ensure this runs inside a git checkout with full history (fetch-depth: 0) and valid CI_BASE_SHA and CI_HEAD_SHA commit references.",
    });
  }
  if (changed.paths.length === 0) return empty;
  const selection = await selectAffectedGuides({
    root,
    changed: changed.paths,
    hostPlatform: resolveHostGuidePlatform(env),
    ...(options.entries === undefined ? {} : { entries: options.entries }),
  });
  if (selection.diagnostics.length > 0) {
    throw new Error(
      `${INCLUDE_CHANGED_FLAG} could not resolve affected guides:\n${selection.diagnostics
        .map((diagnostic) => `  ${diagnostic.code}: ${diagnostic.message}`)
        .join("\n")}`,
    );
  }
  const { eligible, run, deferred } = planChangedE2eAdmission(selection.guides, {
    smokeFiles: new Set(smokeFiles),
    includeDeferred,
    ...(options.maxChangedE2e === undefined ? {} : { maxChangedE2e: options.maxChangedE2e }),
  });
  const selected = new Set([...eligible, ...run].map(({ file }) => file));
  const missing: string[] = [];
  for (const file of selected) {
    if (!(await Bun.file(join(root, file)).exists())) missing.push(file);
  }
  if (missing.length > 0) {
    throw new Error(
      `${INCLUDE_CHANGED_FLAG} selected generated scenario file(s) missing on disk: ${missing.join(", ")}. Run \`bun run codegen\` first.`,
    );
  }

  if (reportDeferrals && deferred.size > 0) {
    const entries = [...deferred];
    const guidance = entries.some(([, { kind }]) => kind === "cap")
      ? " Request live guides on a draft to run scenarios deferred by the timeout or count cap before merge: `bun run ci-defer <PR>`, see docs/contributing/ci.md#request-live-guides-before-review."
      : "";
    options.onNotice?.(
      `::warning title=guide-e2e-changed::Deferring ${deferred.size} changed non-@smoke [e2e] scenario(s) to nightly: ${entries.map(([file, { reason }]) => `${file} (${reason})`).join(", ")}.${guidance}`,
    );
    if (env.GITHUB_STEP_SUMMARY) {
      const bullets = entries.map(([file, { reason }]) => `- \`${file}\`: ${reason}`).join("\n");
      const footer = guidance === "" ? "" : `\n${guidance.trim()}\n`;
      try {
        await appendFile(
          env.GITHUB_STEP_SUMMARY,
          `\n## Changed guide e2e scenarios deferred to nightly\n\n${bullets}\n${footer}`,
        );
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        options.onNotice?.(
          "::warning title=guide-e2e-changed::Could not append e2e deferrals to the job summary.",
        );
      }
    }
  }
  return {
    files: run.map(({ file }) => file),
    // Used only for scenarios CI has not timed yet. Optional live guides budget the full
    // authored timeout, including for cap-deferred ones, because PR CI's quarter-timeout
    // weight fits only scenarios already under the 10-minute PR cap.
    weights: new Map(
      run.map(({ file, timeoutMs }) => [file, includeDeferred ? timeoutMs : Math.round(timeoutMs / 4)]),
    ),
  };
};
