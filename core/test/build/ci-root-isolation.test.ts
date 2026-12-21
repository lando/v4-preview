import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { ROOT_ENV_VARIABLES } from "@lando/paths/overlay";
import * as Schema from "effect/Schema";

const repoRoot = resolve(import.meta.dirname, "../../..");
const rootKeys = Object.values(ROOT_ENV_VARIABLES);

const WorkflowJobs = Schema.Struct({
  jobs: Schema.Record(
    Schema.String,
    Schema.Struct({
      env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      steps: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.optionalKey(Schema.String),
            uses: Schema.optionalKey(Schema.String),
            with: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
            run: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
    }),
  ),
});

test("setup-ci composite action exports every isolated Lando root via GITHUB_ENV", async () => {
  const action = await Bun.file(resolve(repoRoot, ".github/actions/setup-ci/action.yml")).text();
  for (const key of rootKeys) {
    expect(action).toMatch(new RegExp(`echo "${key}=\\$base/.*>> "\\$GITHUB_ENV"`));
  }
  expect(action).not.toContain("$HOME/.local/share/lando");
  expect(action).not.toContain("$HOME/.cache/lando");
});

test.each([
  { workflow: "ci.yml", job: "provider-integration-linux-x64-runner" },
  { workflow: "ci.yml", job: "provider-integration-windows-x64" },
  { workflow: "ci.yml", job: "guide-scenarios-linux-x64-runner" },
  { workflow: "ci.yml", job: "guide-e2e-linux-x64-runner" },
  { workflow: "ci.yml", job: "container-helper" },
  { workflow: "nightly.yml", job: "provider-lando-e2e-linux-x64" },
  { workflow: "nightly.yml", job: "service-listeners-linux-x64" },
  { workflow: "nightly.yml", job: "published-manifest-setup-linux-x64" },
  { workflow: "nightly.yml", job: "mysql-arm-client-linux-arm64" },
  { workflow: "nightly.yml", job: "browser-guides-e2e-linux-arm64" },
  { workflow: "nightly.yml", job: "remaining-guide-e2e-linux-arm64" },
  { workflow: "nightly.yml", job: "provider-lando-e2e-linux-arm64" },
  { workflow: "nightly.yml", job: "file-sync-contract-linux-x64" },
  { workflow: "provider-matrix.yml", job: "provider-contracts" },
])(
  "$workflow:$job enables root isolation via setup-ci before running workload steps",
  async ({ workflow, job }) => {
    const parsed = Schema.decodeUnknownSync(WorkflowJobs)(
      Bun.YAML.parse(await Bun.file(resolve(repoRoot, ".github/workflows", workflow)).text()),
    );
    const entry = parsed.jobs[job];
    if (entry === undefined) throw new Error(`Missing job ${job} in ${workflow}`);
    for (const key of rootKeys) {
      expect(entry.env?.[key]).toBeUndefined();
    }
    const steps = entry.steps ?? [];
    const setupIndex = steps.findIndex(
      (step) => step.uses === "./.github/actions/setup-ci" && String(step.with?.["isolate-roots"]) === "true",
    );
    expect(setupIndex).toBeGreaterThanOrEqual(0);
    // setup-ci runs right after checkout (index 1) before any workload or provider step.
    expect(setupIndex).toBe(1);
  },
);
