import { join } from "node:path";
import { Option, Schema } from "effect";
import { UNIT_SHARD_COUNT } from "./test-selections.ts";
import { collectShardedTestFiles } from "./test-shards.ts";
import { TEST_TIMINGS_FILE, parseTestTimings } from "./test-timing-data.ts";
import { SHARD_TIMING_ARTIFACT, SHARD_TIMING_FILENAME } from "./unit-shard-timings.ts";

const Revision = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u));
const Id = Schema.Int.check(Schema.isGreaterThan(0));
const RunList = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      databaseId: Id,
      headSha: Revision,
      headBranch: Schema.Literal("main"),
      event: Schema.Literal("push"),
    }),
  ),
);
const JobPages = Schema.fromJsonString(
  Schema.NonEmptyArray(
    Schema.Struct({
      jobs: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          id: Id,
          run_id: Id,
          started_at: Schema.NullOr(Schema.String),
          completed_at: Schema.NullOr(Schema.String),
          head_sha: Revision,
          status: Schema.String,
          conclusion: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  ),
);
const ArtifactRevision = Schema.Struct({ revision: Revision });
const ArtifactPages = Schema.fromJsonString(
  Schema.NonEmptyArray(
    Schema.Struct({
      artifacts: Schema.Array(
        Schema.Struct({
          id: Id,
          name: Schema.String,
          expired: Schema.Boolean,
          created_at: Schema.NullOr(Schema.String),
        }),
      ),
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

const ghBytes = async (args: readonly string[]) => {
  const process = Bun.spawn(["gh", ...args], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const [exit, output] = await Promise.all([process.exited, new Response(process.stdout).bytes()]);
  if (exit !== 0) throw new GitHubCliError(args.join(" "), exit);
  return output;
};

const gh = async (args: readonly string[]) => new TextDecoder().decode(await ghBytes(args));

type ShardSource = { name: string; jobId: number; artifactId: number };

const collectMeasurements = async (
  repository: string,
  directory: string,
  sources: readonly ShardSource[],
  revision: string,
  expected: ReadonlySet<string>,
) => {
  const all = new Map<string, number>();
  for (const { name: shard, artifactId } of sources) {
    const archive = join(directory, `${artifactId}.zip`);
    await Bun.write(
      archive,
      await ghBytes(["api", `repos/${repository}/actions/artifacts/${artifactId}/zip`]),
    );
    const unzip = Bun.spawn(["unzip", "-p", archive, SHARD_TIMING_FILENAME], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    const [exit, json] = await Promise.all([unzip.exited, new Response(unzip.stdout).text()]);
    if (exit !== 0) throw new MeasurementUnavailable(`Unreadable timing document for ${shard}.`);
    let document: unknown;
    try {
      document = JSON.parse(json);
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

const unitJob = "unit-tests-linux-x64-shard";
const unitJobs = shards.map((_, index) => `${unitJob} (${index + 1}, ubuntu-26.04)`);

export const unitShardProblem = (
  run: { readonly databaseId: number; readonly headSha: string },
  jobs: (typeof JobPages.Type)[number]["jobs"],
): string | undefined => {
  const missing = new Set(unitJobs);
  for (const job of jobs) {
    if (job.name !== unitJob && !job.name.startsWith(`${unitJob} (`)) continue;
    if (!unitJobs.includes(job.name)) return `Unexpected unit job ${job.name}.`;
    if (!missing.delete(job.name)) return `Duplicate unit job ${job.name}.`;
    if (job.run_id !== run.databaseId || job.head_sha !== run.headSha) {
      return `${job.name} does not match run #${run.databaseId} at ${run.headSha}.`;
    }
    if (job.status !== "completed") return `${job.name} is ${job.status}.`;
    if (job.conclusion !== "success") return `${job.name} concluded with ${job.conclusion ?? "no result"}.`;
  }
  return missing.size ? `Missing unit jobs: ${[...missing].join(", ")}.` : undefined;
};

// Actions does not expose the producing job ID on an artifact. Bound its creation
// to the matching job returned by filter=latest, even on a partial rerun.
export const shardSources = (
  jobs: (typeof JobPages.Type)[number]["jobs"],
  artifacts: (typeof ArtifactPages.Type)[number]["artifacts"],
): ShardSource[] =>
  shards.map((name, index) => {
    const job = jobs.find((candidate) => candidate.name === unitJobs[index]);
    const matches = artifacts.filter((artifact) => artifact.name === name);
    const artifact = matches[0];
    if (!artifact) throw new MeasurementUnavailable(`Missing shard artifact ${name}.`);
    if (matches.length !== 1) throw new MeasurementUnavailable(`Duplicate shard artifact ${name}.`);
    if (artifact.expired) throw new MeasurementUnavailable(`Expired shard artifact ${name}.`);
    const created = Date.parse(artifact.created_at ?? "");
    if (
      !job ||
      !(Date.parse(job.started_at ?? "") < created && created <= Date.parse(job.completed_at ?? ""))
    ) {
      throw new MeasurementUnavailable(`Cannot place ${name} within its successful shard execution.`);
    }
    return { name, jobId: job.id, artifactId: artifact.id };
  });

const readSources = async (repository: string, run: (typeof RunList.Type)[number]) => {
  const path = `repos/${repository}/actions/runs/${run.databaseId}`;
  const jobs = Schema.decodeUnknownSync(JobPages)(
    await gh(["api", "--paginate", "--slurp", `${path}/jobs?filter=latest&per_page=100`]),
  ).flatMap((page) => page.jobs);
  const problem = unitShardProblem(run, jobs);
  if (problem) throw new MeasurementUnavailable(problem);
  const pages = Schema.decodeUnknownSync(ArtifactPages)(
    await gh(["api", "--paginate", "--slurp", `${path}/artifacts?per_page=100`]),
  );
  return shardSources(
    jobs,
    pages.flatMap((page) => page.artifacts),
  );
};

type Source = { readonly revision: string; readonly repository: string; readonly server: string };

const latestMeasurements = async (source: Source, directory: string) => {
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
    "--commit",
    source.revision,
    "--limit",
    "1000",
    "--json",
    "databaseId,headSha,headBranch,event",
  ]);
  const runs = Schema.decodeUnknownSync(RunList)(response);
  const inventory = new Set(await collectShardedTestFiles(process.cwd()));
  let unavailable: MeasurementUnavailable | undefined;
  // gh lists newest first. Recheck the selected IDs after downloading in case a retry started.
  for (const run of runs) {
    if (run.headSha !== source.revision) continue;
    try {
      const sources = await readSources(source.repository, run);
      const measured = await collectMeasurements(
        source.repository,
        directory,
        sources,
        run.headSha,
        inventory,
      );
      const current = await readSources(source.repository, run);
      if (
        sources.some(
          ({ jobId, artifactId }, index) =>
            current[index]?.jobId !== jobId || current[index]?.artifactId !== artifactId,
        )
      ) {
        throw new MeasurementUnavailable("Unit jobs or artifacts changed during download.");
      }
      return { run, measured, inventory };
    } catch (error) {
      if (!(error instanceof MeasurementUnavailable)) throw error;
      unavailable ??= new MeasurementUnavailable(`CI run #${run.databaseId}: ${error.message}`);
    }
  }
  throw unavailable ?? new MeasurementUnavailable(`No main push CI run found at ${source.revision}.`);
};

const prepare = async (source: Source, directory: string) => {
  const { run, measured, inventory } = await latestMeasurements(source, directory);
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
      `Source: [main push CI run #${run.databaseId}](${source.server}/${source.repository}/actions/runs/${run.databaseId}) at \`${run.headSha}\`.`,
      "",
      `Validated all ${inventory.size} current unit test files across ${shards.length} successful unit shards (one measurement per file).`,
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
