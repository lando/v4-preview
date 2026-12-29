import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { mergeReportSection } from "../../../scripts/ci-maintenance-pr-publish.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const workflowsDir = resolve(repoRoot, ".github/workflows");
const actionsDir = resolve(repoRoot, ".github/actions");
const THIRD_PARTY_PIN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/u;
const USES_LINE = /^\s+(?:-\s+)?uses:\s*(?<value>.+)$/u;

/**
 * Contexts GitHub does not evaluate in `jobs.<id>.env`. Using one there is not a
 * soft failure: GitHub rejects the whole workflow file, reports "workflow file
 * issue" with zero jobs, and falls back to showing the file path as the workflow
 * name. Job-level `env` may only use `github`, `needs`, `strategy`, `matrix`,
 * `vars`, `secrets`, and `inputs`.
 */
const CONTEXTS_INVALID_AT_JOB_LEVEL = ["runner", "steps", "job", "env"] as const;

const EXPRESSION = /\$\{\{(?<body>.*?)\}\}/gu;

type WorkflowJob = {
  readonly env?: Record<string, unknown>;
  readonly if?: unknown;
  readonly needs?: string | readonly string[];
  readonly permissions?: Readonly<Record<string, unknown>>;
  readonly secrets?: Readonly<Record<string, unknown>>;
  readonly steps?: ReadonlyArray<{
    readonly env?: Readonly<Record<string, unknown>>;
    readonly id?: string;
    readonly run?: string;
    readonly uses?: string;
    readonly with?: Readonly<Record<string, unknown>>;
  }>;
  readonly uses?: string;
  readonly strategy?: {
    readonly matrix?: {
      readonly include?: ReadonlyArray<Record<string, unknown>>;
    };
  };
};
type Workflow = {
  readonly name?: unknown;
  readonly on?: {
    readonly pull_request?: unknown;
    readonly schedule?: unknown;
  };
  readonly permissions?: Readonly<Record<string, unknown>>;
  readonly jobs?: Record<string, WorkflowJob>;
};

const MATRIX_CONTEXT = /\bmatrix\s*\./u;

const contextsUsedIn = (value: string): ReadonlyArray<string> =>
  [...value.matchAll(EXPRESSION)].flatMap((match) => {
    const body = match.groups?.body ?? "";
    return [...body.matchAll(/(?<![.\w])(?<name>[a-z]+)\s*\./gu)].map(
      (reference) => reference.groups?.name ?? "",
    );
  });

const readWorkflows = async (): Promise<ReadonlyArray<readonly [string, Workflow]>> => {
  const entries = (await readdir(workflowsDir)).filter((entry) => entry.endsWith(".yml"));
  return Promise.all(
    entries.map(
      async (entry) =>
        [entry, Bun.YAML.parse(await Bun.file(resolve(workflowsDir, entry)).text()) as Workflow] as const,
    ),
  );
};

describe("workflow job-level env contexts", () => {
  test("never references a context GitHub cannot evaluate in job-level env", async () => {
    // Given: every committed workflow, generated or hand-written.
    const workflows = await readWorkflows();

    // When: job-level env values are scanned for context references.
    const violations = workflows.flatMap(([file, workflow]) =>
      Object.entries(workflow.jobs ?? {}).flatMap(([jobId, job]) =>
        Object.entries(job.env ?? {}).flatMap(([key, value]) =>
          contextsUsedIn(String(value))
            .filter((context) => CONTEXTS_INVALID_AT_JOB_LEVEL.some((invalid) => invalid === context))
            .map((context) => `${file} job ${jobId} env.${key} uses ${context}.*`),
        ),
      ),
    );

    // Then: none, otherwise GitHub refuses to run the file at all.
    expect(violations).toEqual([]);
    expect(workflows.length).toBeGreaterThan(0);
  });

  test("keeps every workflow's declared name parseable so runs are not attributed to the path", async () => {
    // Given: a workflow GitHub cannot parse is surfaced by its path, not its name.
    const workflows = await readWorkflows();

    // Then: every workflow declares a name, and never the raw file path.
    for (const [file, workflow] of workflows) {
      const name = workflow.name;
      expect(typeof name === "string" && name.length > 0).toBe(true);
      expect(name).not.toContain(".github/workflows/");
      expect(name).not.toBe(file);
    }
  });

  test("never references matrix in a job-level if", async () => {
    // Given: parsed workflow ASTs. GitHub evaluates job-level if before the
    // matrix expands, so `matrix.*` there is a workflow-file issue and no job starts.
    const workflows = await readWorkflows();

    const violations = workflows.flatMap(([file, workflow]) =>
      Object.entries(workflow.jobs ?? {}).flatMap(([jobId, job]) => {
        if (typeof job.if !== "string" || !MATRIX_CONTEXT.test(job.if)) return [];
        return [`${file} job ${jobId} if uses matrix.*`];
      }),
    );

    expect(violations).toEqual([]);
    expect(workflows.length).toBeGreaterThan(0);
  });

  test("splits provider-matrix so pull requests run only Docker latest", async () => {
    const parsed = Bun.YAML.parse(
      await Bun.file(resolve(workflowsDir, "provider-matrix.yml")).text(),
    ) as Workflow;
    const weekly = parsed.jobs?.["provider-contracts"];
    const dockerLatest = parsed.jobs?.["provider-contracts-docker-latest"];
    const weeklyCells = (weekly?.strategy?.matrix?.include ?? []).map((row) => row.cell);
    const prCells = (dockerLatest?.strategy?.matrix?.include ?? []).map((row) => row.cell);
    const pullRequest = parsed.on?.pull_request;
    const paths =
      pullRequest !== null && typeof pullRequest === "object" && "paths" in pullRequest
        ? pullRequest.paths
        : undefined;

    expect(typeof weekly?.if).toBe("string");
    expect(typeof dockerLatest?.if).toBe("string");
    expect(weekly?.if).toContain("github.event_name != 'pull_request'");
    expect(dockerLatest?.if).toContain("github.event_name == 'pull_request'");
    expect(typeof weekly?.if === "string" && MATRIX_CONTEXT.test(weekly.if)).toBe(false);
    expect(typeof dockerLatest?.if === "string" && MATRIX_CONTEXT.test(dockerLatest.if)).toBe(false);
    expect(weeklyCells).toContain("docker-engine-linux-latest");
    expect(weeklyCells.length).toBeGreaterThan(1);
    expect(prCells).toEqual(["docker-engine-linux-latest"]);
    expect(paths).toEqual([
      "container-runtime/**",
      "core/test/live/nginx-route-cli-live.integration.test.ts",
      "core/test/live/route-cli-live-support.ts",
      "engine/src/planner/endpoints.ts",
      "engine/src/planner/home.ts",
      "engine/src/planner/project-user.ts",
      "engine/src/planner/service-artifact.ts",
      "engine/src/services/app-feature-mutations.ts",
      "engine/src/services/draft.ts",
      "engine/src/services/extends.ts",
      "engine/src/services/extra-args-launcher.ts",
      "plugins/provider-docker/**",
      "plugins/service-lando/src/services/default-images.ts",
      "plugins/service-lando/src/services/nginx*",
      "plugins/service-lando/src/services/static.ts",
      "scripts/provider-matrix*",
      ".github/actions/setup-ci/action.yml",
      ".github/workflows/provider-matrix.yml",
    ]);
  });

  test("pins every third-party action to a commit SHA and resolves every local action/workflow reference", async () => {
    const files: string[] = [];
    for (const pattern of [".github/workflows/*.yml", ".github/actions/*/action.yml"]) {
      for await (const path of new Bun.Glob(pattern).scan({ cwd: repoRoot })) {
        files.push(path);
      }
    }
    expect(files.length).toBeGreaterThan(0);

    const invalidPins: string[] = [];
    const missingLocals: string[] = [];
    const staleHeaders: string[] = [];

    for (const relPath of files.sort()) {
      const content = await Bun.file(resolve(repoRoot, relPath)).text();
      // Every workflow and local composite action must parse cleanly as YAML.
      const parsed: unknown = Bun.YAML.parse(content);
      expect(typeof parsed === "object" && parsed !== null).toBe(true);
      if (/^# Generated by scripts\//mu.test(content)) staleHeaders.push(relPath);

      const lines = content.split("\n");
      for (const [index, line] of lines.entries()) {
        const value = USES_LINE.exec(line)?.groups?.value?.trim();
        if (value === undefined) continue;
        if (value.startsWith("./")) {
          const target = value.startsWith("./.github/actions/")
            ? resolve(actionsDir, value.slice("./.github/actions/".length), "action.yml")
            : resolve(repoRoot, value);
          if (!(await Bun.file(target).exists())) {
            missingLocals.push(`${relPath}:${index + 1} -> ${value}`);
          }
        } else if (!THIRD_PARTY_PIN.test(value)) {
          invalidPins.push(`${relPath}:${index + 1} -> ${value}`);
        }
      }
    }

    expect(staleHeaders).toEqual([]);
    expect(missingLocals).toEqual([]);
    expect(invalidPins).toEqual([]);
  });

  test("reports a failure in any job of a scheduled workflow", async () => {
    const unreported = (await readWorkflows()).flatMap(([file, { on, jobs = {} }]) => {
      const entries = Object.entries(jobs);
      if (on?.schedule === undefined) return [];
      const reported = new Set(
        entries
          .filter(([, job]) => job.uses === "./.github/workflows/_report-failure.yml")
          .flatMap(([id, job]) => [id, ...[job.needs ?? []].flat()]),
      );
      return entries
        .filter(
          ([id, job]) =>
            !reported.has(id) &&
            job.uses !== "./.github/workflows/_maintenance.yml" &&
            !String(job.if).includes("== 'pull_request'"),
        )
        .map(([id]) => `${file}: ${id}`);
    });

    expect(unreported).toEqual([]);
  });

  test("maintenance PR report merging preserves human text outside line-anchored markers", () => {
    const start = "<!-- maintenance-report:start -->";
    const end = "<!-- maintenance-report:end -->";
    const section = `${start}\nnew report\n${end}`;

    expect(mergeReportSection(`Closes #1\n${start}\nold report\n${end}\nNote`, section)).toBe(
      `Closes #1\n${section}\nNote`,
    );
    expect(mergeReportSection(`Closes #1\r\n${start}\r\nold report\r\n${end}\r\nNote`, section)).toBe(
      `Closes #1\n${section}\nNote`,
    );
    expect(mergeReportSection(`Mentions ${start} inline\n${start}\nold\n${end}`, section)).toBe(
      `Mentions ${start} inline\n${section}`,
    );
    expect(mergeReportSection(`${end}\n${start}\nold`, section)).toBe(section);
    expect(mergeReportSection("unmarked body", section)).toBe(section);
  });

  test("maintenance PRs publish from a job that holds the App token and runs no hook or dependency", async () => {
    const workflows = await readWorkflows();
    const jobs = workflows.find(([file]) => file === "_maintenance.yml")?.[1].jobs ?? {};
    const publishSteps = jobs.publish?.steps ?? [];
    const mint = publishSteps.find((step) => step.uses?.startsWith("actions/create-github-app-token@"));
    expect(mint?.id).toBeTruthy();
    expect(mint?.with).toEqual({
      "client-id": "${{ vars.LANDO_AUTOMATION_APP_CLIENT_ID }}",
      "private-key": "${{ secrets.LANDO_AUTOMATION_APP_PRIVATE_KEY }}",
      "permission-contents": "write",
      "permission-pull-requests": "write",
    });

    // Steps in one job share a runner, so the token lives in a job that runs nothing the bump job can change.
    const token = `\${{ steps.${mint?.id}.outputs.token }}`;
    const publish = publishSteps.find((step) => step.run === "bun run scripts/ci-maintenance-pr.ts publish");
    expect(publish?.env?.GH_TOKEN).toBe(token);
    expect(
      publishSteps.filter((step) => JSON.stringify(step).includes(token)).map((step) => step.run),
    ).toEqual([publish?.run]);
    expect(JSON.stringify(jobs.publish)).not.toMatch(
      /inputs\.(?:prepare|check-and-report|test-selection|verify)/u,
    );
    expect(publishSteps.find((step) => step.uses === "./.github/actions/setup-ci")?.with).toEqual({
      install: "false",
    });
    expect(JSON.stringify([jobs.bump, jobs.verify])).not.toContain("LANDO_AUTOMATION_APP");
    for (const job of [jobs.bump, jobs.verify, jobs.publish]) {
      const checkout = job?.steps?.find((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkout?.with?.token).toBeUndefined();
      expect(checkout?.with?.["persist-credentials"]).toBe(false);
    }
    expect(jobs.bump?.permissions).toEqual({ actions: "read", contents: "read", "pull-requests": "read" });
    expect(jobs.verify?.permissions).toEqual({ contents: "read" });
    expect(jobs.publish?.permissions).toEqual({ contents: "read" });

    // A called workflow can't raise the caller's permissions, so every caller grants what its jobs request.
    const level = (value: unknown): number => ["none", "read", "write"].indexOf(String(value ?? "none"));
    const requested = Object.values(jobs).flatMap((job) => Object.entries(job.permissions ?? {}));
    const callers = workflows.flatMap(([file, workflow]) =>
      Object.values(workflow.jobs ?? {})
        .filter((job) => job.uses === "./.github/workflows/_maintenance.yml")
        .map((job) => ({ file, job, granted: job.permissions ?? workflow.permissions ?? {} })),
    );
    expect(callers.length).toBeGreaterThan(0);
    for (const { file, job, granted } of callers) {
      expect(job.secrets?.LANDO_AUTOMATION_APP_PRIVATE_KEY).toBe(
        "${{ secrets.LANDO_AUTOMATION_APP_PRIVATE_KEY }}",
      );
      const missing = requested.filter(([scope, value]) => level(granted[scope]) < level(value));
      expect({ file, missing }).toEqual({ file, missing: [] });
    }
  });
});
