import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { formatCanarySummary } from "../../../scripts/stock-artifact-age-canary.ts";
import {
  STOCK_ARTIFACT_ISSUE_IDENTITY,
  StockArtifactIssueError,
  buildManagedIssueBody,
  canaryActionableFingerprint,
  reconcileStockArtifactIssue,
} from "../../../scripts/stock-artifact-issue.ts";
import type { TagLookup } from "../../../scripts/stock-artifact-registry.ts";
import type { UpstreamCycleReport } from "../../../scripts/stock-artifact-upstream-cycles.ts";

const now = Date.parse("2026-12-09T00:00:00Z");
const noSleep = async () => undefined;
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const sampleLookups: readonly TagLookup[] = [
  {
    tag: "golang:1.23",
    verdict: "stale",
    rebuiltAtMs: Date.parse("2025-08-13T00:00:00Z"),
    source: "hub-last-updated",
  },
  {
    tag: "redis:7",
    verdict: "fresh",
    rebuiltAtMs: Date.parse("2026-12-01T00:00:00Z"),
    source: "hub-last-updated",
  },
];

const sampleUpstream: UpstreamCycleReport = {
  checkedProducts: 2,
  eolFindings: [
    { service: "go", version: "1.23", status: "eol", eolDate: "2025-08-12", allVersionsEol: true },
    {
      service: "php",
      version: "8.2",
      status: "approaching",
      eolDate: "2026-12-31",
      daysUntilEol: 22,
      allVersionsEol: false,
    },
  ],
  findings: [{ service: "redis", catalogMax: "7", cycle: "8.12", releaseDate: "2026-11-22" }],
};

const makeGh = (issues: readonly unknown[]) => {
  const calls: { readonly args: readonly string[]; readonly input?: string }[] = [];
  const gh = async (args: readonly string[], input?: string): Promise<string> => {
    calls.push({ args, ...(input === undefined ? {} : { input }) });
    if (args[0] === "api") return JSON.stringify([issues]);
    return "";
  };
  return { gh, calls };
};

test("fingerprint ignores volatile day counters and ordering while tracking actionable changes", () => {
  const first = canaryActionableFingerprint(sampleLookups, sampleUpstream);
  const weekLater = canaryActionableFingerprint([...sampleLookups].reverse(), {
    ...sampleUpstream,
    eolFindings: [
      {
        service: "php",
        version: "8.2",
        status: "approaching",
        eolDate: "2026-12-31",
        daysUntilEol: 15,
        allVersionsEol: false,
      },
      { service: "go", version: "1.23", status: "eol", eolDate: "2025-08-12", allVersionsEol: true },
    ],
  });
  expect(weekLater.fingerprint).toBe(first.fingerprint);
  expect(first.hasActionableFindings).toBe(true);
  expect(first.canClose).toBe(false);

  const changed = canaryActionableFingerprint(sampleLookups, {
    ...sampleUpstream,
    findings: [{ service: "redis", catalogMax: "7", cycle: "8.14", releaseDate: "2026-12-15" }],
  });
  expect(changed.fingerprint).not.toBe(first.fingerprint);
});

test("creates, skips unchanged, updates, reopens, and closes the managed issue", async () => {
  const markdown = formatCanarySummary(sampleLookups, now, sampleUpstream);
  const createdMock = makeGh([]);
  expect(
    await reconcileStockArtifactIssue({
      repo: "lando/v4-preview",
      lookups: sampleLookups,
      upstream: sampleUpstream,
      markdown,
      gh: createdMock.gh,
      sleep: noSleep,
    }),
  ).toBe("created");
  const createCall = createdMock.calls.find((call) => call.args[0] === "issue");
  expect(createCall?.args).toEqual([
    "issue",
    "create",
    "--repo",
    "lando/v4-preview",
    "--title",
    STOCK_ARTIFACT_ISSUE_IDENTITY.title,
    "--body-file",
    "-",
  ]);
  const initialBody = createCall?.input ?? "";
  expect(initialBody).toStartWith(`${STOCK_ARTIFACT_ISSUE_IDENTITY.marker}\n<!-- sha256:`);

  const openIssue = {
    number: 99,
    title: STOCK_ARTIFACT_ISSUE_IDENTITY.title,
    body: initialBody,
    state: "open",
    user: { login: "github-actions[bot]" },
  };

  // Day-count drift in markdown does not rewrite the issue when actionable fingerprint matches.
  const unchangedMock = makeGh([openIssue]);
  const nextWeekMarkdown = formatCanarySummary(sampleLookups, now + 7 * 86_400_000, {
    ...sampleUpstream,
    eolFindings: sampleUpstream.eolFindings.map((row) =>
      row.status === "approaching" ? { ...row, daysUntilEol: 15 } : row,
    ),
  });
  expect(
    await reconcileStockArtifactIssue({
      repo: "lando/v4-preview",
      lookups: sampleLookups,
      upstream: {
        ...sampleUpstream,
        eolFindings: sampleUpstream.eolFindings.map((row) =>
          row.status === "approaching" ? { ...row, daysUntilEol: 15 } : row,
        ),
      },
      markdown: nextWeekMarkdown,
      gh: unchangedMock.gh,
      sleep: noSleep,
    }),
  ).toBe("unchanged");
  expect(unchangedMock.calls.filter((call) => call.args[0] === "issue")).toEqual([]);

  // Changing findings edits the existing issue.
  const updatedUpstream: UpstreamCycleReport = {
    ...sampleUpstream,
    findings: [{ service: "redis", catalogMax: "7", cycle: "8.14", releaseDate: "2026-12-20" }],
  };
  const updatedMock = makeGh([openIssue]);
  expect(
    await reconcileStockArtifactIssue({
      repo: "lando/v4-preview",
      lookups: sampleLookups,
      upstream: updatedUpstream,
      markdown: formatCanarySummary(sampleLookups, now, updatedUpstream),
      gh: updatedMock.gh,
      sleep: noSleep,
    }),
  ).toBe("updated");
  expect(updatedMock.calls.filter((call) => call.args[0] === "issue").map((c) => c.args.slice(0, 3))).toEqual(
    [["issue", "edit", "99"]],
  );

  // Reopens a closed managed issue and updates its body first when findings changed.
  const reopenMock = makeGh([{ ...openIssue, state: "closed" }]);
  expect(
    await reconcileStockArtifactIssue({
      repo: "lando/v4-preview",
      lookups: sampleLookups,
      upstream: updatedUpstream,
      markdown: formatCanarySummary(sampleLookups, now, updatedUpstream),
      gh: reopenMock.gh,
      sleep: noSleep,
    }),
  ).toBe("reopened");
  expect(reopenMock.calls.filter((call) => call.args[0] === "issue").map((c) => c.args.slice(0, 3))).toEqual([
    ["issue", "edit", "99"],
    ["issue", "reopen", "99"],
  ]);

  // Closes the open issue on a clean report with no unknowns or fetch errors.
  const cleanLookups: readonly TagLookup[] = [
    { tag: "redis:7", verdict: "fresh", rebuiltAtMs: now, source: "hub-last-updated" },
  ];
  const cleanUpstream: UpstreamCycleReport = { findings: [], eolFindings: [], checkedProducts: 1 };
  const closeMock = makeGh([openIssue]);
  expect(
    await reconcileStockArtifactIssue({
      repo: "lando/v4-preview",
      lookups: cleanLookups,
      upstream: cleanUpstream,
      markdown: formatCanarySummary(cleanLookups, now, cleanUpstream),
      gh: closeMock.gh,
      sleep: noSleep,
    }),
  ).toBe("closed");
  expect(closeMock.calls.filter((call) => call.args[0] === "issue").map((c) => c.args.slice(0, 3))).toEqual([
    ["issue", "close", "99"],
  ]);

  // Does not create an issue on an initial clean run.
  const cleanNoopMock = makeGh([]);
  expect(
    await reconcileStockArtifactIssue({
      repo: "lando/v4-preview",
      lookups: cleanLookups,
      upstream: cleanUpstream,
      markdown: formatCanarySummary(cleanLookups, now, cleanUpstream),
      gh: cleanNoopMock.gh,
      sleep: noSleep,
    }),
  ).toBe("clean-noop");
  expect(cleanNoopMock.calls.filter((call) => call.args[0] === "issue")).toEqual([]);
});

test("preserves open issues on outages, skips outage-only creation, rejects duplicates, and retries 502s", async () => {
  const openIssue = {
    number: 99,
    title: STOCK_ARTIFACT_ISSUE_IDENTITY.title,
    body: `${STOCK_ARTIFACT_ISSUE_IDENTITY.marker}\n<!-- sha256:${"0".repeat(64)} -->\nold`,
    state: "open",
    user: { login: "github-actions[bot]" },
  };
  const failedUpstream: UpstreamCycleReport = {
    checkedProducts: 2,
    findings: [],
    eolFindings: [],
    fetchError: "Failed to fetch redis: HTTP 503",
    failedProducts: ["redis"],
  };
  // Open issue is neither closed nor overwritten on a major upstream outage (>= 50% failed).
  const openOutageMock = makeGh([openIssue]);
  expect(
    await reconcileStockArtifactIssue({
      repo: "lando/v4-preview",
      lookups: sampleLookups,
      upstream: failedUpstream,
      markdown: formatCanarySummary(sampleLookups, now, failedUpstream),
      gh: openOutageMock.gh,
      sleep: noSleep,
    }),
  ).toBe("skipped-incomplete");
  expect(openOutageMock.calls.filter((call) => call.args[0] === "issue")).toEqual([]);

  // A single-product upstream failure (1 of 24) still updates an open issue with healthy findings.
  const minorPartialUpstream: UpstreamCycleReport = {
    checkedProducts: 24,
    findings: sampleUpstream.findings,
    eolFindings: sampleUpstream.eolFindings,
    fetchError: "Failed to fetch redis: HTTP 404",
    failedProducts: ["redis"],
  };
  const partialMock = makeGh([openIssue]);
  expect(
    await reconcileStockArtifactIssue({
      repo: "lando/v4-preview",
      lookups: sampleLookups,
      upstream: minorPartialUpstream,
      markdown: formatCanarySummary(sampleLookups, now, minorPartialUpstream),
      gh: partialMock.gh,
      sleep: noSleep,
    }),
  ).toBe("updated");
  expect(partialMock.calls.filter((call) => call.args[0] === "issue").map((c) => c.args.slice(0, 3))).toEqual(
    [["issue", "edit", "99"]],
  );

  // Total registry outage preserves an open issue as well.
  const totalUnknown: readonly TagLookup[] = [
    { tag: "golang:1.23", verdict: "unknown", detail: "Docker Hub HTTP 503" },
  ];
  const registryOutageMock = makeGh([openIssue]);
  expect(
    await reconcileStockArtifactIssue({
      repo: "lando/v4-preview",
      lookups: totalUnknown,
      upstream: sampleUpstream,
      markdown: formatCanarySummary(totalUnknown, now, sampleUpstream),
      gh: registryOutageMock.gh,
      sleep: noSleep,
    }),
  ).toBe("skipped-incomplete");
  expect(registryOutageMock.calls.filter((call) => call.args[0] === "issue")).toEqual([]);

  // Outage-only run with no open issue does not open a spurious issue.
  const noIssueOutageMock = makeGh([]);
  expect(
    await reconcileStockArtifactIssue({
      repo: "lando/v4-preview",
      lookups: totalUnknown,
      upstream: failedUpstream,
      markdown: formatCanarySummary(totalUnknown, now, failedUpstream),
      gh: noIssueOutageMock.gh,
      sleep: noSleep,
    }),
  ).toBe("skipped-incomplete");
  expect(noIssueOutageMock.calls.filter((call) => call.args[0] === "issue")).toEqual([]);

  const dupes = makeGh([openIssue, { ...openIssue, number: 100 }]);
  await expect(
    reconcileStockArtifactIssue({
      repo: "lando/v4-preview",
      lookups: [],
      upstream: failedUpstream,
      markdown: "",
      gh: dupes.gh,
      sleep: noSleep,
    }),
  ).rejects.toThrow("Multiple managed stock artifact freshness issues");

  let apiCalls = 0;
  let editCalls = 0;
  const retryingGh = async (args: readonly string[]): Promise<string> => {
    if (args[0] === "api") {
      apiCalls++;
      if (apiCalls === 1) throw new StockArtifactIssueError("gh api failed (1): gh: HTTP 502");
      return JSON.stringify([[openIssue]]);
    }
    if (args[0] === "issue" && args[1] === "edit") {
      editCalls++;
      if (editCalls === 1) throw new StockArtifactIssueError("gh issue edit failed (1): HTTP 503");
    }
    return "";
  };
  expect(
    await reconcileStockArtifactIssue({
      repo: "lando/v4-preview",
      lookups: sampleLookups,
      upstream: sampleUpstream,
      markdown: formatCanarySummary(sampleLookups, now, sampleUpstream),
      gh: retryingGh,
      sleep: noSleep,
    }),
  ).toBe("updated");
  expect(apiCalls).toBe(2);
  expect(editCalls).toBe(2);
});

test("compacts the Fresh section if the full body would exceed GitHub's 65,536-char limit", () => {
  const hugeFresh = `# Stock artifact age canary\n\n## Stale (1)\n\n| \`a:1\` | stale |\n\n## Fresh (500)\n\n${"x".repeat(70_000)}\n`;
  const body = buildManagedIssueBody(hugeFresh, "a".repeat(64));
  expect(body.length).toBeLessThanOrEqual(65_536);
  expect(body).toContain("## Stale (1)");
  expect(body).toContain("Omitted from issue body for size");
});

test.skipIf(process.platform === "win32")(
  "the CLI ignores gh by default and reconciles the managed issue only with --reconcile-issue",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-stock-artifact-issue-cli-"));
    roots.push(root);
    const preload = join(root, "fake-fetch.ts");
    const script = resolve(import.meta.dirname, "../../../scripts/stock-artifact-age-canary.ts");
    await Bun.write(
      preload,
      `globalThis.fetch = async (url) => {
      const href = String(url);
      if (href.startsWith("https://endoflife.date/")) return Response.json([]);
      return href.startsWith("https://hub.docker.com/")
        ? Response.json({ last_updated: "2020-01-01T00:00:00Z" })
        : new Response(null, { status: 404 });
    };`,
    );
    const fakeGhScript = join(root, "fake-gh.ts");
    await Bun.write(
      fakeGhScript,
      `const root = process.env.CANARY_GH_ROOT;
const args = process.argv.slice(2);
const body = await new Response(Bun.stdin.stream()).text();
const file = Bun.file(root + '/calls.jsonl');
const prev = (await file.exists()) ? await file.text() : '';
await Bun.write(file, prev + JSON.stringify({ args, body }) + '\\n');
if (args[0] === 'api') process.stdout.write('[[]]');
`,
    );
    await Bun.write(join(root, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${fakeGhScript}" "$@"\n`);
    await chmod(join(root, "gh"), 0o755);

    const runCli = async (extraArgs: readonly string[]) => {
      await Bun.write(join(root, "calls.jsonl"), "");
      const child = Bun.spawn([process.execPath, "--preload", preload, script, ...extraArgs], {
        env: {
          ...process.env,
          PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
          GH_REPO: "lando/v4-preview",
          CANARY_GH_ROOT: root,
          GITHUB_STEP_SUMMARY: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [status, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const rawCalls = (await Bun.file(join(root, "calls.jsonl")).text()).trim();
      const calls = rawCalls ? rawCalls.split("\n").map((line) => JSON.parse(line)) : [];
      return { status, stdout, stderr, calls };
    };

    const readOnly = await runCli([]);
    expect(readOnly.status).toBe(0);
    expect(readOnly.calls).toEqual([]);

    const reconciled = await runCli(["--reconcile-issue"]);
    expect(reconciled.status).toBe(0);
    expect(reconciled.calls.map((call) => call.args.slice(0, 2))).toEqual([
      ["api", "--paginate"],
      ["issue", "create"],
    ]);
    expect(reconciled.calls[1]?.body).toContain(STOCK_ARTIFACT_ISSUE_IDENTITY.marker);
  },
  20_000,
);
