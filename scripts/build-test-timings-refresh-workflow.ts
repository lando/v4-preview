import { resolve } from "node:path";
import { formatGeneratedPaths } from "./_codegen-output.ts";
import { renderMaintenanceWorkflow } from "./maintenance-workflow.ts";
import { TEST_TIMINGS_FILE } from "./test-timing-data.ts";

export const renderTestTimingsRefreshWorkflow = (): string =>
  renderMaintenanceWorkflow({
    name: "test-timings-refresh",
    cron: "30 2 * * *",
    branch: "automation/test-timings-refresh",
    ownedPaths: [TEST_TIMINGS_FILE],
    // The CI dispatch event runs the broad suite again. The snapshot has already been
    // measured in CI; preparation checks its provenance, values and exact file coverage.
    dispatchCi: false,
    proposal: {
      name: "Propose unit-test timings from successful main CI",
      prepareFromMain: `CANDIDATE_DIR="$(mktemp -d "$RUNNER_TEMP/test-timings.XXXXXX")"
bun run scripts/propose-test-timings.ts "$BASE_REVISION" "$CANDIDATE_DIR"
if [ ! -f "$CANDIDATE_DIR/${TEST_TIMINGS_FILE}" ]; then exit 0; fi`,
      prepare: `git restore --source=origin/main --worktree -- ${TEST_TIMINGS_FILE}
cp "$CANDIDATE_DIR/${TEST_TIMINGS_FILE}" ${TEST_TIMINGS_FILE}`,
      checkAndReport: `TITLE="Refresh unit-test shard timings"
BODY_FILE="$CANDIDATE_DIR/report.md"`,
    },
  });

if (import.meta.main) {
  const output = resolve(import.meta.dirname, "../.github/workflows/test-timings-refresh.yml");
  await Bun.write(output, renderTestTimingsRefreshWorkflow());
  await formatGeneratedPaths([output, import.meta.path]);
}
