import { generatedScenarioPath } from "../build-guide-scenarios.ts";
import type { AffectedGuide } from "./affected-guides.ts";

const MAX_CHANGED_E2E_SCENARIOS = 6;
const MAX_CHANGED_E2E_SCENARIO_TIMEOUT_MS = 600_000;

// Nightly supplies CURL_CA_BUNDLE against the local mkcert root when setup skips installing the CA.
const CHANGED_E2E_NIGHTLY_ONLY_REASONS: ReadonlyMap<string, string> = new Map([
  [
    generatedScenarioPath("bun-shell-scripts", "smoke-published-url", undefined),
    "requires nightly's CURL_CA_BUNDLE trust for host curl against local HTTPS",
  ],
]);

interface Candidate {
  readonly file: string;
  readonly timeoutMs: number;
}

interface ChangedE2eAdmission {
  /** Individually eligible generated files must exist even when CI falls back to smoke only. */
  readonly eligible: readonly Candidate[];
  readonly run: readonly Candidate[];
  readonly deferred: ReadonlyMap<string, string>;
}

export const planChangedE2eAdmission = (
  guides: readonly AffectedGuide[],
  options?: {
    readonly smokeFiles?: ReadonlySet<string>;
    readonly maxChangedE2e?: number;
  },
): ChangedE2eAdmission => {
  const candidates = new Map<string, number>();
  for (const guide of guides) {
    for (const variant of guide.variants) {
      if (variant.layer !== "e2e" || variant.prCiSkip !== undefined) continue;
      if (options?.smokeFiles?.has(variant.generatedFile) ?? variant.smoke) continue;
      candidates.set(
        variant.generatedFile,
        Math.max(variant.timeoutMs, candidates.get(variant.generatedFile) ?? variant.timeoutMs),
      );
    }
  }

  const eligible: Candidate[] = [];
  const deferred = new Map<string, string>();
  for (const [file, timeoutMs] of [...candidates].sort(([a], [b]) => a.localeCompare(b))) {
    const nightlyReason = CHANGED_E2E_NIGHTLY_ONLY_REASONS.get(file);
    if (nightlyReason !== undefined) {
      deferred.set(file, nightlyReason);
    } else if (timeoutMs > MAX_CHANGED_E2E_SCENARIO_TIMEOUT_MS) {
      deferred.set(
        file,
        `timeout ${timeoutMs}ms > ${MAX_CHANGED_E2E_SCENARIO_TIMEOUT_MS}ms PR cap; lower the timeout or tag @smoke`,
      );
    } else {
      eligible.push({ file, timeoutMs });
    }
  }

  const maxChanged = options?.maxChangedE2e ?? MAX_CHANGED_E2E_SCENARIOS;
  if (eligible.length > maxChanged) {
    const reason = `${eligible.length} eligible extra scenarios exceed the PR cap of ${maxChanged}; PR CI runs @smoke only`;
    for (const { file } of eligible) deferred.set(file, reason);
    return { eligible, run: [], deferred };
  }
  return { eligible, run: eligible, deferred };
};
