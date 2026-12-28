import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UninstallStepResult } from "@lando/sdk/schema";
import { DateTime } from "effect";
import { writeFileAtomicViaRename } from "../cache/atomic";
import type { PurgeEngineReport } from "../install/purge-engine-report";
import type { UninstallMode, UninstallReport } from "./uninstall";

export const uninstallReportPath = (userDataRoot: string): string =>
  join(userDataRoot, "uninstall", "report.json");

export const fallbackUninstallReportPath = async (reportFallbackDir?: string): Promise<string> => {
  const fallbackDir = reportFallbackDir ?? (await mkdtemp(join(tmpdir(), "lando-uninstall-")));
  return join(fallbackDir, "lando-uninstall-report.json");
};

export const writeUninstallReport = async (input: {
  readonly reportPath: string;
  readonly mode: UninstallMode;
  readonly steps: ReadonlyArray<UninstallStepResult>;
  readonly engines?: ReadonlyArray<PurgeEngineReport>;
}): Promise<string> => {
  const report: UninstallReport = {
    status: input.steps.some((step) => step.outcome === "failed") ? "failed" : "completed",
    mode: input.mode,
    updatedAt: DateTime.formatIso(DateTime.nowUnsafe()),
    steps: input.steps,
    ...(input.engines === undefined || input.engines.length === 0 ? {} : { engines: input.engines }),
  };
  await writeFileAtomicViaRename(input.reportPath, `${JSON.stringify(report, null, 2)}\n`);
  return input.reportPath;
};
