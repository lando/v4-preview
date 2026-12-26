import { resolve } from "node:path";
import type { TestOwnershipIssue } from "./test-ownership.ts";
import { type ContributorTestPreset, type TestSelection, UNIT_SHARD_COUNT } from "./test-selections.ts";

const record = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : undefined;

interface WorkflowStep {
  readonly run: string;
  readonly enabled: boolean;
}

interface WorkflowJob {
  readonly steps: readonly WorkflowStep[];
  readonly shards: readonly number[];
  readonly uploadsResults: boolean;
}

const UPLOAD_RESULTS_ACTION = "./.github/actions/upload-test-results";
const uploadsResults = (rawSteps: unknown): boolean =>
  Array.isArray(rawSteps) && rawSteps.some((step: unknown) => record(step)?.uses === UPLOAD_RESULTS_ACTION);

const substituteInputs = (text: string, inputs: Readonly<Record<string, string>>): string =>
  text.replace(/\$\{\{\s*inputs\.([A-Za-z0-9_-]+)\s*\}\}/gu, (match, name: string) =>
    Object.hasOwn(inputs, name) ? (inputs[name] ?? "") : match,
  );

const stepConditionEnabled = (condition: unknown, inputs?: Readonly<Record<string, string>>): boolean => {
  if (condition === false || condition === "false") return false;
  if (typeof condition !== "string" || inputs === undefined) return true;
  // Evaluate simple `inputs.<name> != ''` or `inputs.<name> == '<value>'` guards inside reusable templates.
  for (const match of condition.matchAll(/\binputs\.([A-Za-z0-9_-]+)\s*(!=|==)\s*'([^']*)'/gu)) {
    const [, name, op, expected] = match;
    if (name === undefined || expected === undefined || !Object.hasOwn(inputs, name)) continue;
    const actual = inputs[name] ?? "";
    const satisfied = op === "==" ? actual === expected : actual !== expected;
    if (!satisfied && !condition.includes("||")) return false;
  }
  return true;
};

const stringifyInputValues = (
  defaults: Readonly<Record<string, unknown>> | undefined,
  overrides: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(defaults ?? {})) {
    const def = record(value)?.default;
    result[key] = def === undefined || def === null ? "" : String(def);
  }
  for (const [key, value] of Object.entries(overrides ?? {})) {
    result[key] = value === undefined || value === null ? "" : String(value);
  }
  return result;
};

const loadActionSteps = async (
  workflowsRoot: string,
  uses: string,
  withRecord: Readonly<Record<string, unknown>> | undefined,
): Promise<readonly WorkflowStep[]> => {
  if (!uses.startsWith("./.github/actions/")) return [];
  const relativeActionDir = uses.slice("./.github/actions/".length);
  const actionPath = resolve(workflowsRoot, "..", "actions", relativeActionDir, "action.yml");
  const file = Bun.file(actionPath);
  if (!(await file.exists())) return [];
  const parsed = record(Bun.YAML.parse(await file.text()));
  const inputs = stringifyInputValues(record(parsed?.inputs), withRecord);
  const rawSteps = record(parsed?.runs)?.steps;
  if (!Array.isArray(rawSteps)) return [];
  return rawSteps.flatMap((step: unknown): readonly WorkflowStep[] => {
    const entry = record(step);
    if (typeof entry?.run !== "string") return [];
    return [
      {
        run: substituteInputs(entry.run, inputs),
        enabled: stepConditionEnabled(entry.if, inputs),
      },
    ];
  });
};

const parseRawSteps = async (
  workflowsRoot: string,
  rawSteps: unknown,
  inputs?: Readonly<Record<string, string>>,
): Promise<readonly WorkflowStep[]> => {
  if (!Array.isArray(rawSteps)) return [];
  const collected: WorkflowStep[] = [];
  for (const step of rawSteps) {
    const entry = record(step);
    if (entry === undefined) continue;
    const enabled = stepConditionEnabled(entry.if, inputs);
    if (typeof entry.run === "string") {
      collected.push({
        run: inputs === undefined ? entry.run : substituteInputs(entry.run, inputs),
        enabled,
      });
    } else if (enabled && typeof entry.uses === "string" && entry.uses.startsWith("./.github/actions/")) {
      const actionSteps = await loadActionSteps(workflowsRoot, entry.uses, record(entry.with));
      collected.push(...actionSteps);
    }
  }
  return collected;
};

const parseWorkflowDocuments = async (
  root: string,
): Promise<ReadonlyMap<string, Readonly<Record<string, unknown>>>> => {
  const docs = new Map<string, Readonly<Record<string, unknown>>>();
  for await (const path of new Bun.Glob("*.{yml,yaml}").scan({ cwd: root, onlyFiles: true })) {
    const parsed = record(Bun.YAML.parse(await Bun.file(resolve(root, path)).text()));
    if (parsed !== undefined) docs.set(path, parsed);
  }
  return docs;
};

const resolveJobs = async (
  root: string,
  docs: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  doc: Readonly<Record<string, unknown>>,
): Promise<ReadonlyMap<string, WorkflowJob>> => {
  const jobs = record(doc.jobs);
  const resolved = new Map<string, WorkflowJob>();
  for (const [id, value] of Object.entries(jobs ?? {})) {
    const job = record(value);
    const shards = record(record(job?.strategy)?.matrix)?.shard;
    let steps: readonly WorkflowStep[] = [];
    let uploads = uploadsResults(job?.steps);
    if (typeof job?.uses === "string" && job.uses.startsWith("./.github/workflows/")) {
      const targetName = job.uses.slice("./.github/workflows/".length);
      const targetDoc = docs.get(targetName);
      if (targetDoc !== undefined) {
        const callInputs = record(record(record(targetDoc.on)?.workflow_call)?.inputs);
        const inputs = stringifyInputValues(callInputs, record(job.with));
        const targetJobs = record(targetDoc.jobs);
        const expanded: WorkflowStep[] = [];
        for (const targetJobValue of Object.values(targetJobs ?? {})) {
          const targetJob = record(targetJobValue);
          expanded.push(...(await parseRawSteps(root, targetJob?.steps, inputs)));
          uploads ||= uploadsResults(targetJob?.steps);
        }
        steps = expanded;
      }
    } else {
      steps = await parseRawSteps(root, job?.steps);
    }
    resolved.set(id, {
      steps,
      uploadsResults: uploads,
      shards:
        Array.isArray(shards) && shards.every((entry: unknown): entry is number => typeof entry === "number")
          ? shards
          : [],
    });
  }
  return resolved;
};

const invokes = (run: string, command: readonly string[]): boolean => {
  const escaped = command
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join(String.raw`[\t ]+`);
  const environment = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)[\t ]+)*`;
  return new RegExp(String.raw`(?:^|[;&|\n])[\t ]*${environment}${escaped}(?=$|[\s;&|])`, "mu").test(run);
};

export const checkWorkflowBindings = async (
  root: string,
  {
    selections,
    presets,
  }: {
    readonly selections: readonly TestSelection[];
    readonly presets: readonly ContributorTestPreset[];
  },
): Promise<readonly TestOwnershipIssue[]> => {
  const docs = await parseWorkflowDocuments(root);
  const workflows = new Map<string, ReadonlyMap<string, WorkflowJob>>();
  for (const [path, doc] of docs) {
    workflows.set(path, await resolveJobs(root, docs, doc));
  }
  const issues: TestOwnershipIssue[] = [];
  for (const [workflow, jobs] of workflows) {
    for (const [job, { steps }] of jobs) {
      for (const { run, enabled } of steps) {
        if (enabled && /(?:^|[\s;&|])bun(?:[\t ]+--no-orphans)?[\t ]+test(?=$|[\s;&|])/mu.test(run))
          issues.push({
            code: "RAW_BUN_TEST",
            paths: [workflow, job],
            remediation:
              "Declare the files in scripts/test-selections.ts and replace raw Bun tests in .github/workflows/ with bun run test:selection <id>.",
          });
      }
      for (const preset of presets) {
        const ids = [preset.id, `"${preset.id}"`, `'${preset.id}'`];
        // Even a disabled step must not declare a contributor preset.
        if (
          steps.some(({ run }) =>
            ids.some((id) =>
              ["test:selection", "scripts/run-test-selection.ts"].some(
                (script) => invokes(run, ["bun", "run", script, id]) || invokes(run, ["bun", script, id]),
              ),
            ),
          )
        )
          issues.push({
            code: "WORKFLOW_PRESET",
            paths: [preset.id, workflow, job],
            remediation: "Remove the contributor preset from the workflow in .github/workflows/.",
          });
      }
    }
  }
  for (const selection of selections) {
    if (selection.jobs.length === 0)
      issues.push({
        code: "UNBOUND_SELECTION",
        paths: [selection.id],
        remediation:
          "Declare an executing workflow job in scripts/test-selections.ts, or record an intentional gap in MANUAL_TESTS in scripts/test-ownership.ts.",
      });
    for (const { workflow, job } of selection.jobs) {
      const steps = workflows.get(workflow)?.get(job)?.steps ?? [];
      const command =
        selection.runner === "go"
          ? ["bun", "run", "scripts/build-container-helper.ts", "--test"]
          : ["bun", "run", "test:selection", selection.id];
      if (!steps.some(({ run, enabled }) => enabled && invokes(run, command)))
        issues.push({
          code: "UNBOUND_SELECTION",
          paths: [selection.id, workflow, job],
          remediation:
            "Add the declared runner step to the workflow in .github/workflows/, or correct its job binding in scripts/test-selections.ts.",
        });
    }
  }
  const unit = workflows.get("ci.yml")?.get("unit-tests-linux-x64-shard");
  const expected = Array.from({ length: UNIT_SHARD_COUNT }, (_, index) => index + 1);
  if (
    !unit?.steps.some(
      ({ run, enabled }) =>
        enabled &&
        invokes(run, ["bun", "run", "test:unit:shard", `\${{ matrix.shard }}/${UNIT_SHARD_COUNT}`]),
    ) ||
    JSON.stringify(unit.shards) !== JSON.stringify(expected)
  )
    issues.push({
      code: "UNBOUND_SELECTION",
      paths: ["unit", "ci.yml", "unit-tests-linux-x64-shard"],
      remediation: `Run bun run test:unit:shard with matrix.shard equal to 1..${UNIT_SHARD_COUNT} in .github/workflows/ci.yml.`,
    });
  const reporting = new Map<string, readonly [string, string]>([
    ["ci.yml\0unit-tests-linux-x64-shard", ["ci.yml", "unit-tests-linux-x64-shard"]],
  ]);
  for (const selection of selections)
    if (selection.runner !== "go")
      for (const { workflow, job } of selection.jobs) reporting.set(`${workflow}\0${job}`, [workflow, job]);
  for (const [workflow, jobs] of workflows)
    for (const [job, { steps }] of jobs)
      if (
        steps.some(
          ({ run, enabled }) =>
            enabled &&
            (invokes(run, ["bun", "run", "scripts/test-reporters/run-guide-scenarios.ts"]) ||
              invokes(run, ["bun", "scripts/test-reporters/run-guide-scenarios.ts"])),
        )
      )
        reporting.set(`${workflow}\0${job}`, [workflow, job]);
  for (const [workflow, job] of reporting.values()) {
    const resolved = workflows.get(workflow)?.get(job);
    if (resolved !== undefined && !resolved.uploadsResults)
      issues.push({
        code: "RESULTS_NOT_UPLOADED",
        paths: [workflow, job],
        remediation: `Add a step to ${workflow} ${job} after its tests: \`uses: ${UPLOAD_RESULTS_ACTION}\` with \`if: \${{ !cancelled() }}\` and \`job-index: \${{ strategy.job-index }}\`, so its per-test results reach the CI skip report.`,
      });
  }
  return issues;
};
