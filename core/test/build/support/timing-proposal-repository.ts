import { chmod, mkdir, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { UNIT_SHARD_COUNT } from "../../../../scripts/test-selections.ts";
import { TEST_TIMINGS_FILE } from "../../../../scripts/test-timing-data.ts";
import { SHARD_TIMING_ARTIFACT, SHARD_TIMING_FILENAME } from "../../../../scripts/unit-shard-timings.ts";
import type { createMaintenanceFixture } from "./maintenance-workflow-harness.ts";

export const branch = "automation/test-timings-refresh";
export const inventory = {
  "scripts/absolute.test.ts": 100,
  "scripts/relative.test.ts": 21_000,
  "scripts/unchanged.test.ts": 0,
  "scripts/slower.test.ts": 1_250,
  "scripts/faster.test.ts": 700,
  "scripts/new.test.ts": 20,
};
export const baseline = {
  "scripts/absolute.test.ts": 50,
  "scripts/relative.test.ts": 20_000,
  "scripts/unchanged.test.ts": 0,
  "scripts/slower.test.ts": 1_000,
  "scripts/faster.test.ts": 1_000,
  "scripts/deleted.test.ts": 5_000,
};

export type Fixture = Awaited<ReturnType<typeof createMaintenanceFixture>>;
export const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export const seedBaseline = async (fixture: Fixture) => {
  await Bun.write(join(fixture.work, "package.json"), json({ workspaces: [] }));
  await Bun.write(join(fixture.work, TEST_TIMINGS_FILE), json({ version: 1, files: baseline }));
  for (const path of Object.keys(inventory)) await Bun.write(join(fixture.work, path), "export {};\n");
  await fixture.git("add", "package.json", "scripts", TEST_TIMINGS_FILE);
  await fixture.git("commit", "-m", "commit timing baseline and unit inventory");
  await fixture.git("push", "origin", "main");
};

export const seedRollingBranch = async (fixture: Fixture, advanceMain: boolean) => {
  await fixture.git("checkout", "-b", branch);
  await Bun.write(
    join(fixture.work, TEST_TIMINGS_FILE),
    json({
      version: 1,
      files: { ...baseline, "scripts/slower.test.ts": 5_000, "scripts/relative.test.ts": 24_000 },
    }),
  );
  await fixture.git("commit", "-am", "pending timings");
  const pending = await fixture.git("rev-parse", "HEAD");
  await fixture.git("push", "origin", branch);
  await fixture.git("checkout", "main");
  if (advanceMain) {
    await Bun.write(
      join(fixture.work, TEST_TIMINGS_FILE),
      json({
        version: 1,
        files: { ...baseline, "scripts/slower.test.ts": 1_500, "scripts/relative.test.ts": 21_000 },
      }),
    );
    await fixture.git("commit", "-am", "refresh conflicting baseline on main");
    await fixture.git("push", "origin", "main");
  }
  return pending;
};

type Measurements = {
  readonly files?: Readonly<Record<string, number>>;
  readonly damage?:
    | "missing-artifact"
    | "expired-artifact"
    | "missing-document"
    | "invalid-timing"
    | "incomplete"
    | "duplicate"
    | "extra"
    | "empty"
    | "mismatched-sha";
  readonly run?: "stale" | "manual" | "none" | "failed";
  readonly ghFailure?: "run list" | "api --paginate" | "run download";
};

export const seedMeasurements = async (fixture: Fixture, measurement: Measurements = {}) => {
  const revision = await fixture.git("rev-parse", "main");
  const staleRevision = await fixture.git("rev-parse", "main^");
  const temp = join(fixture.runnerTemp, "github");
  const bin = join(fixture.root, "bin");
  const gh = join(bin, "gh");
  const bun = join(bin, "bun");
  await mkdir(temp);
  await Bun.write(
    join(temp, "runs.json"),
    json(
      measurement.run === "none"
        ? []
        : [
            {
              databaseId: 1234,
              headSha: measurement.run === "stale" ? staleRevision : revision,
              headBranch: "main",
              event: measurement.run === "manual" ? "workflow_dispatch" : "push",
              conclusion: measurement.run === "failed" ? "failure" : "success",
            },
          ],
    ),
  );
  const entries = Object.entries(measurement.files ?? inventory);
  const artifacts = [];
  for (let shard = 1; shard <= UNIT_SHARD_COUNT; shard++) {
    if (measurement.damage === "missing-artifact" && shard === 1) continue;
    const files = new Map(entries.filter((_, index) => index % UNIT_SHARD_COUNT === shard - 1));
    if (shard === 1) {
      if (measurement.damage === "incomplete") files.delete("scripts/absolute.test.ts");
      if (measurement.damage === "invalid-timing") files.set("scripts/absolute.test.ts", -1);
      if (measurement.damage === "extra") files.set("scripts/outside.test.ts", 100);
      if (measurement.damage === "duplicate") files.set("scripts/relative.test.ts", 100);
    }
    const name = `${SHARD_TIMING_ARTIFACT}-${shard}`;
    artifacts.push({ name, expired: measurement.damage === "expired-artifact" && shard === 1 });
    await mkdir(join(temp, name));
    if (measurement.damage === "missing-document" && shard === 1) continue;
    await Bun.write(
      join(temp, name, SHARD_TIMING_FILENAME),
      json({
        version: 1,
        revision: measurement.damage === "mismatched-sha" && shard === 1 ? staleRevision : revision,
        files: measurement.damage === "empty" && shard === 1 ? {} : Object.fromEntries(files),
      }),
    );
  }
  await Bun.write(
    join(temp, "artifacts.json"),
    json([{ artifacts: artifacts.slice(0, 1) }, { artifacts: artifacts.slice(1) }]),
  );
  await rename(gh, `${gh}-default`);
  await Bun.write(
    gh,
    `#!/bin/bash
set -euo pipefail
root="$RUNNER_TEMP/github"
if [ "$1 $2" = ${JSON.stringify(measurement.ghFailure ?? "")} ]; then
  echo "gh: Server Error (HTTP 502)" >&2
  exit 77
fi
case "$1 $2" in
  'run list')
    # Yield the trusted source only for the main push filter against this repository.
    test "$*" = "run list --repo fixture/repository --workflow ci.yml --branch main --event push --status success --limit 1 --json databaseId,headSha,headBranch,event,conclusion"
    cat "$root/runs.json" ;;
  'api --paginate')
    test "$*" = "api --paginate --slurp repos/fixture/repository/actions/runs/1234/artifacts?per_page=100"
    cat "$root/artifacts.json" ;;
  'run download')
    test "$3 $4 $5 $6" = "1234 --repo fixture/repository --dir"
    mkdir -p "$7"
    destination="$7"
    shift 7
    while [ "$#" -gt 0 ]; do
      test "$1" = "--name"
      if [ -d "$root/$2" ]; then cp -R "$root/$2" "$destination/"; fi
      shift 2
    done ;;
  *) exec "$0-default" "$@" ;;
esac
`,
  );
  const script = resolve(import.meta.dirname, "../../../../scripts/propose-test-timings.ts");
  await Bun.write(
    bun,
    `#!/bin/bash
set -euo pipefail
test "$1 $2" = "run scripts/propose-test-timings.ts"
shift 2
export GITHUB_REPOSITORY=fixture/repository GITHUB_SERVER_URL=https://example.invalid
exec env -u NODE_PRESERVE_SYMLINKS "$REAL_BUN" run ${JSON.stringify(script)} "$@"
`,
  );
  await chmod(gh, 0o755);
  await chmod(bun, 0o755);
  return revision;
};
