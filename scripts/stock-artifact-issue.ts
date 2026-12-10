import { managedIssueListArgs, ownedReportIssues } from "./managed-report-issue.ts";
import type { TagLookup } from "./stock-artifact-registry.ts";
import type { UpstreamCycleReport } from "./stock-artifact-upstream-cycles.ts";

export const STOCK_ARTIFACT_ISSUE_IDENTITY = {
  title: "Stock artifact freshness report",
  marker: "<!-- lando-stock-artifact-canary:v1 -->",
} as const;

const FINGERPRINT_COMMENT = /^<!-- sha256:([a-f0-9]{64}) -->$/mu;
const MAX_ISSUE_BODY_CHARS = 65_536;
const RETRY_DELAYS_MS = [400, 800, 1_600, 3_200];

export class StockArtifactIssueError extends Error {
  override readonly name = "StockArtifactIssueError";
  constructor(readonly detail: string) {
    super(detail);
  }
}

export type GhRunner = (args: readonly string[], input?: string) => Promise<string>;

export type ReconcileOutcome =
  | "created"
  | "updated"
  | "reopened"
  | "closed"
  | "unchanged"
  | "clean-noop"
  | "skipped-incomplete";

const defaultGh: GhRunner = async (args, input) => {
  const child = Bun.spawn(["gh", ...args], {
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 120_000,
  });
  const [output, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new StockArtifactIssueError(`gh ${args.join(" ")} failed (${code}): ${error.trim()}`);
  }
  return output;
};

const isTransientBadGateway = (error: unknown): boolean =>
  error instanceof StockArtifactIssueError &&
  /(?:HTTP 502|\(HTTP 502\)|HTTP 503|\(HTTP 503\))/u.test(error.detail);

const ghWithRetry = async (
  gh: GhRunner,
  args: readonly string[],
  sleep: (ms: number) => Promise<void>,
  input?: string,
): Promise<string> => {
  for (const delayMs of [...RETRY_DELAYS_MS, undefined]) {
    try {
      return await gh(args, input);
    } catch (error) {
      if (!isTransientBadGateway(error) || delayMs === undefined) throw error;
      await sleep(delayMs);
    }
  }
  throw new StockArtifactIssueError(`gh ${args.join(" ")} made no attempt`);
};

const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Computes a deterministic digest over stable actionable findings only. Volatile
 * age counters ("N days") are excluded so unchanged weekly runs do not rewrite the issue.
 */
export const canaryActionableFingerprint = (
  lookups: readonly TagLookup[],
  upstream: UpstreamCycleReport,
): {
  readonly fingerprint: string;
  readonly hasActionableFindings: boolean;
  readonly hasIncompleteLookup: boolean;
  readonly hasMajorOutage: boolean;
  readonly canClose: boolean;
} => {
  const eol = [...upstream.eolFindings]
    .map(({ service, version, status, eolDate, allVersionsEol }) => ({
      service,
      version,
      status,
      eolDate,
      allVersionsEol,
    }))
    .sort((a, b) => compareCodeUnits(JSON.stringify(a), JSON.stringify(b)));
  const newer = [...upstream.findings]
    .map(({ service, catalogMax, cycle, releaseDate }) => ({
      service,
      catalogMax,
      cycle,
      releaseDate,
    }))
    .sort((a, b) => compareCodeUnits(JSON.stringify(a), JSON.stringify(b)));
  const stale = lookups
    .filter((row) => row.verdict === "stale")
    .map((row) => row.tag)
    .sort();
  const unknown = lookups
    .filter((row) => row.verdict === "unknown")
    .map((row) => row.tag)
    .sort();
  const failedProducts = [...(upstream.failedProducts ?? [])].sort();
  const hasTopLevelUpstreamError = upstream.fetchError !== undefined && failedProducts.length === 0;
  const payload = {
    eol,
    newer,
    stale,
    unknown,
    failedProducts,
    hasTopLevelUpstreamError,
  };
  const fingerprint = Bun.CryptoHasher.hash("sha256", JSON.stringify(payload), "hex");
  const hasActionableFindings = eol.length > 0 || newer.length > 0 || stale.length > 0;
  const hasUpstreamFailure = upstream.fetchError !== undefined || failedProducts.length > 0;
  const hasIncompleteLookup = hasUpstreamFailure || unknown.length > 0;
  const checkedProducts = upstream.checkedProducts ?? 0;
  const upstreamMajorOutage =
    hasUpstreamFailure &&
    (checkedProducts === 0 || failedProducts.length === 0 || failedProducts.length * 2 >= checkedProducts);
  const allImagesUnknown = lookups.length > 0 && unknown.length === lookups.length;
  const hasMajorOutage = upstreamMajorOutage || allImagesUnknown;
  const canClose = !hasActionableFindings && !hasIncompleteLookup;
  return { fingerprint, hasActionableFindings, hasIncompleteLookup, hasMajorOutage, canClose };
};

export const extractIssueFingerprint = (body: string | null | undefined): string | undefined => {
  if (typeof body !== "string") return undefined;
  return FINGERPRINT_COMMENT.exec(body)?.[1];
};

export const buildManagedIssueBody = (markdown: string, fingerprint: string): string => {
  const footer =
    "Managed by the weekly `stock-artifact-age-canary` workflow. Updated only when actionable findings change.";
  const header = `${STOCK_ARTIFACT_ISSUE_IDENTITY.marker}\n<!-- sha256:${fingerprint} -->`;
  const full = `${header}\n${markdown.trimEnd()}\n\n${footer}\n`;
  if (full.length <= MAX_ISSUE_BODY_CHARS) return full;

  // Drop the collapsible Fresh section first so actionable findings stay intact.
  const withoutFresh = markdown.replace(
    /\n## Fresh \(\d+\)[\s\S]*$/u,
    "\n## Fresh\n\nOmitted from issue body for size; see the workflow run summary.\n",
  );
  const compact = `${header}\n${withoutFresh.trimEnd()}\n\n${footer}\n`;
  if (compact.length <= MAX_ISSUE_BODY_CHARS) return compact;
  throw new StockArtifactIssueError(
    "The stock artifact freshness report exceeds GitHub's issue body limit; see the step summary.",
  );
};

export const reconcileStockArtifactIssue = async (options: {
  readonly repo: string;
  readonly lookups: readonly TagLookup[];
  readonly upstream: UpstreamCycleReport;
  readonly markdown: string;
  readonly gh?: GhRunner;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<ReconcileOutcome> => {
  const { repo, lookups, upstream, markdown } = options;
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repo)) {
    throw new StockArtifactIssueError("GH_REPO or GITHUB_REPOSITORY must identify owner/repository.");
  }
  const gh = options.gh ?? defaultGh;
  const sleep = options.sleep ?? Bun.sleep;
  const { fingerprint, hasActionableFindings, hasMajorOutage, canClose } = canaryActionableFingerprint(
    lookups,
    upstream,
  );

  const issues = ownedReportIssues(
    await ghWithRetry(gh, managedIssueListArgs(repo), sleep),
    STOCK_ARTIFACT_ISSUE_IDENTITY,
  );
  if (issues.length > 1) {
    throw new StockArtifactIssueError(
      "Multiple managed stock artifact freshness issues found; reconcile manually.",
    );
  }
  const existing = issues[0];

  if (canClose) {
    if (existing !== undefined && existing.state === "open") {
      await ghWithRetry(
        gh,
        [
          "issue",
          "close",
          String(existing.number),
          "--repo",
          repo,
          "--comment",
          "All stock images and mapped upstream service cycles are current.",
        ],
        sleep,
      );
      return "closed";
    }
    return "clean-noop";
  }

  // Never overwrite an open issue on an upstream or total-registry outage, and never
  // create, reopen, or churn an issue when only incomplete lookups exist.
  if (!hasActionableFindings || (existing?.state === "open" && hasMajorOutage)) {
    return "skipped-incomplete";
  }

  const body = buildManagedIssueBody(markdown, fingerprint);
  if (existing === undefined) {
    await gh(
      ["issue", "create", "--repo", repo, "--title", STOCK_ARTIFACT_ISSUE_IDENTITY.title, "--body-file", "-"],
      body,
    );
    return "created";
  }

  const unchanged = extractIssueFingerprint(existing.body) === fingerprint;
  if (!unchanged) {
    await ghWithRetry(
      gh,
      ["issue", "edit", String(existing.number), "--repo", repo, "--body-file", "-"],
      sleep,
      body,
    );
  }
  if (existing.state === "closed") {
    await ghWithRetry(gh, ["issue", "reopen", String(existing.number), "--repo", repo], sleep);
    return "reopened";
  }
  return unchanged ? "unchanged" : "updated";
};
