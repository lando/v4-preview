import { join } from "node:path";
import { Option, Schema } from "effect";
import { UNIT_SHARD_COUNT } from "./test-selections.ts";
import { collectShardedTestFiles } from "./test-shards.ts";
import { TEST_TIMINGS_FILE, parseTestTimings } from "./test-timing-data.ts";
import { SHARD_TIMING_ARTIFACT, SHARD_TIMING_FILENAME } from "./unit-shard-timings.ts";

const Revision = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u));
const RunList = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      databaseId: Schema.Int.check(Schema.isGreaterThan(0)),
      headSha: Revision,
      headBranch: Schema.Literal("main"),
      event: Schema.Literal("push"),
      conclusion: Schema.Literal("success"),
    }),
  ),
);
const ArtifactRevision = Schema.Struct({ revision: Revision });
const ArtifactPages = Schema.fromJsonString(
  Schema.NonEmptyArray(
    Schema.Struct({
      artifacts: Schema.Array(Schema.Struct({ name: Schema.String, expired: Schema.Boolean })),
    }),
  ),
);
const shards = Array.from(
  { length: UNIT_SHARD_COUNT },
  (_, index) => `${SHARD_TIMING_ARTIFACT}-${index + 1}`,
);

class MeasurementUnavailable extends Error {
  override readonly name = "MeasurementUnavailable";
}

class GitHubCliError extends Error {
  override readonly name = "GitHubCliError";
  constructor(
    readonly command: string,
    readonly exitCode: number,
  ) {
    super(`GitHub CLI ${command} exited ${exitCode}.`);
  }
}

const gh = async (args: readonly string[]): Promise<string> => {
  const process = Bun.spawn(["gh", ...args], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const [exit, output] = await Promise.all([process.exited, new Response(process.stdout).text()]);
  if (exit !== 0) throw new GitHubCliError(args.join(" "), exit);
  return output;
};

const collectMeasurements = async (directory: string, revision: string, expected: ReadonlySet<string>) => {
  const all = new Map<string, number>();
  for (const shard of shards) {
    const file = Bun.file(join(directory, shard, SHARD_TIMING_FILENAME));
    if (!(await file.exists())) throw new MeasurementUnavailable(`Missing timing document for ${shard}.`);
    let document: unknown;
    try {
      document = await file.json();
    } catch (error) {
      if (error instanceof SyntaxError) throw new MeasurementUnavailable(`Invalid JSON in ${shard}.`);
      throw error;
    }
    const identity = Schema.decodeUnknownOption(ArtifactRevision)(document);
    if (Option.isNone(identity) || identity.value.revision !== revision) {
      throw new MeasurementUnavailable(`${shard} does not describe revision ${revision}.`);
    }
    let timings: ReadonlyMap<string, number>;
    try {
      timings = parseTestTimings(document, shard);
    } catch (error) {
      if (error instanceof TypeError) throw new MeasurementUnavailable(`Invalid timing data in ${shard}.`);
      throw error;
    }
    if (timings.size === 0) throw new MeasurementUnavailable(`${shard} has no timings.`);
    for (const [path, ms] of timings) {
      if (!expected.has(path)) {
        throw new MeasurementUnavailable(`${shard} has a timing outside the current unit inventory.`);
      }
      if (all.has(path)) {
        throw new MeasurementUnavailable(`More than one shard measured ${JSON.stringify(path)}.`);
      }
      all.set(path, ms);
    }
  }
  if (all.size !== expected.size) {
    throw new MeasurementUnavailable(
      `Timings cover ${all.size} of ${expected.size} current unit test files.`,
    );
  }
  return all;
};

// Single-run timing samples are noisy. Require both a material absolute difference
// and a relative shift: 250 ms and 20% of the committed value. Inventory changes
// always count; keep the old key order so timing-only updates don't reorder the file.
const MIN_DELTA_MS = 250;
const MIN_DELTA_PERCENT = 20;
const selectChanges = (baseline: ReadonlyMap<string, number>, measured: ReadonlyMap<string, number>) => {
  const files = new Map(baseline);
  let updated = 0;
  let removed = 0;
  let added = 0;
  for (const path of baseline.keys()) {
    if (!measured.has(path)) {
      files.delete(path);
      removed++;
    }
  }
  for (const [path, next] of [...measured].sort(([left], [right]) => left.localeCompare(right, "en"))) {
    const previous = baseline.get(path);
    if (previous === undefined) {
      files.set(path, next);
      added++;
      continue;
    }
    const delta = Math.abs(next - previous);
    if (delta >= MIN_DELTA_MS && delta >= previous / (100 / MIN_DELTA_PERCENT)) {
      files.set(path, next);
      updated++;
    }
  }
  return { files: Object.fromEntries(files), added, updated, removed };
};

const prepare = async (
  source: { readonly revision: string; readonly repository: string; readonly server: string },
  directory: string,
) => {
  const response = await gh([
    "run",
    "list",
    "--repo",
    source.repository,
    "--workflow",
    "ci.yml",
    "--branch",
    "main",
    "--event",
    "push",
    "--status",
    "success",
    "--limit",
    "1",
    "--json",
    "databaseId,headSha,headBranch,event,conclusion",
  ]);
  const runs = Schema.decodeUnknownOption(RunList)(response);
  if (Option.isNone(runs)) throw new MeasurementUnavailable("Invalid successful main CI run metadata.");
  const run = runs.value[0];
  if (run === undefined) throw new MeasurementUnavailable("No successful main push CI run found.");
  if (run.headSha !== source.revision) {
    throw new MeasurementUnavailable(
      `Latest successful main push CI run #${run.databaseId} measured ${run.headSha}, not current main ${source.revision}.`,
    );
  }
  const pages = Schema.decodeUnknownSync(ArtifactPages)(
    await gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${source.repository}/actions/runs/${run.databaseId}/artifacts?per_page=100`,
    ]),
  );
  const available = pages.flatMap((page) => page.artifacts);
  for (const shard of shards) {
    const matches = available.filter((artifact) => artifact.name === shard);
    if (matches.length === 0) throw new MeasurementUnavailable(`Missing shard artifact ${shard}.`);
    if (matches.every((artifact) => artifact.expired)) {
      throw new MeasurementUnavailable(`Expired shard artifact ${shard}.`);
    }
  }
  const artifacts = join(directory, "shards");
  await gh([
    "run",
    "download",
    String(run.databaseId),
    "--repo",
    source.repository,
    "--dir",
    artifacts,
    ...shards.flatMap((name) => ["--name", name]),
  ]);
  const inventory = new Set(await collectShardedTestFiles(process.cwd()));
  const measured = await collectMeasurements(artifacts, run.headSha, inventory);
  const baseline = parseTestTimings(await Bun.file(TEST_TIMINGS_FILE).json(), TEST_TIMINGS_FILE);
  const { files, added, updated, removed } = selectChanges(baseline, measured);
  if (added + updated + removed === 0) {
    throw new MeasurementUnavailable(
      `All ${inventory.size} timings are unchanged or below the noise threshold.`,
    );
  }
  await Bun.write(
    join(directory, "report.md"),
    [
      `Source: [successful main push CI run #${run.databaseId}](${source.server}/${source.repository}/actions/runs/${run.databaseId}) at \`${run.headSha}\`.`,
      "",
      `Validated all ${inventory.size} current unit test files across ${shards.length} shards (one measurement per file).`,
      "",
      `Timings: ${added} added, ${updated} updated, ${removed} removed.`,
      `Existing timings change only when the delta is at least ${MIN_DELTA_MS} ms and ${MIN_DELTA_PERCENT}% of the committed value.`,
      "",
    ].join("\n"),
  );
  await Bun.write(
    join(directory, TEST_TIMINGS_FILE),
    `${JSON.stringify({ version: 1, revision: run.headSha, files }, null, 2)}\n`,
  );
};

if (import.meta.main) {
  const [rawRevision, directory] = Bun.argv.slice(2);
  const revision = Schema.decodeUnknownSync(Revision)(rawRevision);
  const { GITHUB_REPOSITORY: repository, GITHUB_SERVER_URL: server } = process.env;
  if (!directory || !repository || !server) {
    throw new TypeError(
      "Expected a main revision, candidate directory, GITHUB_REPOSITORY and GITHUB_SERVER_URL.",
    );
  }
  try {
    await prepare({ revision, repository, server }, directory);
  } catch (error) {
    if (!(error instanceof MeasurementUnavailable)) throw error;
    console.log(`::notice::[test-timings-refresh] No proposal: ${error.message}`);
  }
}
