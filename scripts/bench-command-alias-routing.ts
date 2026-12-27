#!/usr/bin/env bun
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { appToolingCompilationCachePath } from "@lando/engine/cache/paths";
import { Schema } from "effect";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DEFAULT_BASELINE = resolve(REPO_ROOT, "scripts/bench-baselines.json");
const DEFAULT_BINARY = resolve(REPO_ROOT, "core/dist/lando");

/** The Landofile the stale index was built from, and the one the app has now. */
const INDEXED_LANDOFILE = "name: alias-bench\ntooling:\n  greet:\n    service: :host\n    cmd: echo hi\n";
const CURRENT_LANDOFILE = `${INDEXED_LANDOFILE}commandAliases:\n  custom:\n    ver: meta:version\n`;

/** The command index state every sample of a case starts from. */
type IndexState = "fresh" | "stale" | "missing";

/** What a sample must have run: help for a command, the command itself, or a Tab that offered these. */
type Ran =
  | { readonly help: string }
  | { readonly command: string }
  | { readonly offers: ReadonlyArray<string> };

interface BenchCase {
  readonly id: string;
  readonly state: IndexState;
  readonly argv: ReadonlyArray<string>;
  readonly ran: Ran;
}

const tab = (word: string): ReadonlyArray<string> => ["__internal:complete", "1", "bash", "1", "lando", word];

/** Alias routing and shell completion on and off the fresh-index path; no case may rebuild the index. */
export const CASES: ReadonlyArray<BenchCase> = [
  { id: "remappable-help-fresh", state: "fresh", argv: ["version", "--help"], ran: { help: "meta:version" } },
  { id: "remappable-help-stale", state: "stale", argv: ["version", "--help"], ran: { help: "meta:version" } },
  {
    id: "remappable-help-missing",
    state: "missing",
    argv: ["version", "--help"],
    ran: { help: "meta:version" },
  },
  {
    id: "remappable-help-command-stale",
    state: "stale",
    argv: ["help", "version"],
    ran: { help: "meta:version" },
  },
  { id: "fixed-help-stale", state: "stale", argv: ["stop", "--help"], ran: { help: "app:stop" } },
  { id: "canonical-help-stale", state: "stale", argv: ["app:stop", "--help"], ran: { help: "app:stop" } },
  { id: "custom-alias-run-stale", state: "stale", argv: ["ver"], ran: { command: "meta:version" } },
  { id: "complete-task-fresh", state: "fresh", argv: tab("gree"), ran: { offers: ["greet"] } },
  { id: "complete-task-stale", state: "stale", argv: tab("gree"), ran: { offers: [] } },
  { id: "complete-built-in-stale", state: "stale", argv: tab("star"), ran: { offers: ["start"] } },
];

interface Options {
  readonly binary: string;
  readonly baselinePath: string;
  readonly runs?: number;
  readonly json: boolean;
}

const usage = `Usage: bun run scripts/bench-command-alias-routing.ts [options]

Times command-alias routing and shell completion in an app whose command index is fresh, stale,
or missing. Every sample starts from that index state, must run the intended command, and must
leave the index as it found it.

Options:
  --binary <path>     Lando binary to benchmark (default: core/dist/lando)
  --baseline <path>   Baseline JSON path (default: scripts/bench-baselines.json)
  --runs <n>          Override the warm runs for every case (default: case or baseline warmRuns)
  --json              Emit a JSON summary
`;

const positiveInteger = (value: number, label: string): number => {
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`${label} must be a positive integer, got ${value}`);
  return value;
};

export const parseArgs = (argv: ReadonlyArray<string>): Options => {
  let binary = DEFAULT_BINARY;
  let baselinePath = DEFAULT_BASELINE;
  let runs: number | undefined;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${arg} requires a value`);
      index += 1;
      return next;
    };
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(usage);
      process.exit(0);
    } else if (arg === "--binary") binary = resolve(value());
    else if (arg === "--baseline") baselinePath = resolve(value());
    else if (arg === "--runs") runs = positiveInteger(Number(value()), "--runs");
    else if (arg === "--json") json = true;
    else throw new Error(`Unknown option ${arg}`);
  }
  return { binary, baselinePath, ...(runs === undefined ? {} : { runs }), json };
};

const Budget = Schema.Number.check(Schema.isGreaterThan(0));
const Count = Schema.Int.check(Schema.isGreaterThan(0));
const BaselineFile = Schema.Struct({
  commandAliasRouting: Schema.Struct({
    allowedRegressionPercent: Budget,
    coldRuns: Count,
    warmRuns: Count,
    cases: Schema.Record(
      Schema.String,
      Schema.Struct({ baselineWarmP95Ms: Budget, warmRuns: Schema.optionalKey(Count) }),
    ),
  }),
});

type Baseline = (typeof BaselineFile.Type)["commandAliasRouting"];

/** The tracked budgets, which must cover every case. */
export const readBaseline = async (path: string): Promise<Baseline> => {
  const { commandAliasRouting: baseline } = Schema.decodeUnknownSync(BaselineFile)(
    await Bun.file(path).json(),
  );
  const unbudgeted = CASES.filter(({ id }) => baseline.cases[id] === undefined).map(({ id }) => id);
  if (unbudgeted.length > 0)
    throw new Error(`commandAliasRouting.cases has no baselineWarmP95Ms for ${unbudgeted.join(", ")}`);
  return baseline;
};

interface Fixture {
  readonly app: string;
  readonly env: Record<string, string | undefined>;
  readonly indexPath: string;
  /** The index built from the current Landofile, and the one built from the previous Landofile. */
  readonly fresh: Uint8Array;
  readonly stale: Uint8Array;
}

const run = async (binary: string, fixture: Pick<Fixture, "app" | "env">, argv: ReadonlyArray<string>) => {
  const proc = Bun.spawn({
    cmd: [binary, ...argv],
    cwd: fixture.app,
    env: fixture.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

const readIndex = async (path: string): Promise<Uint8Array | undefined> => {
  const file = Bun.file(path);
  return (await file.exists()) ? file.bytes() : undefined;
};

const sameBytes = (left: Uint8Array | undefined, right: Uint8Array | undefined) =>
  left === undefined || right === undefined ? left === right : Buffer.from(left).equals(right);

const refreshIndex = async (binary: string, fixture: Pick<Fixture, "app" | "env" | "indexPath">) => {
  const result = await run(binary, fixture, ["app:cache:refresh"]);
  if (result.exitCode !== 0) throw new Error(`app:cache:refresh failed: ${result.stderr.trim()}`);
  const bytes = await readIndex(fixture.indexPath);
  if (bytes === undefined) throw new Error(`app:cache:refresh wrote no index at ${fixture.indexPath}`);
  return bytes;
};

/** An app with isolated Lando roots, and its index as built from the previous and the current Landofile. */
const makeFixture = async (binary: string, sandbox: string): Promise<Fixture> => {
  const app = join(sandbox, "app");
  await mkdir(app, { recursive: true });
  const env = {
    ...process.env,
    LANDO_USER_CONF_ROOT: join(sandbox, "conf"),
    LANDO_USER_DATA_ROOT: join(sandbox, "data"),
    LANDO_USER_CACHE_ROOT: join(sandbox, "cache"),
  };
  const base = {
    app,
    env,
    indexPath: appToolingCompilationCachePath(env.LANDO_USER_CACHE_ROOT, await realpath(app)),
  };
  await Bun.write(join(app, ".lando.yml"), INDEXED_LANDOFILE);
  const stale = await refreshIndex(binary, base);
  // The next write gets its own modification time, which the index records.
  await Bun.sleep(20);
  await Bun.write(join(app, ".lando.yml"), CURRENT_LANDOFILE);
  const fresh = await refreshIndex(binary, base);
  return { ...base, fresh, stale };
};

const enter = async (fixture: Fixture, state: IndexState): Promise<Uint8Array | undefined> => {
  switch (state) {
    case "fresh":
      await Bun.write(fixture.indexPath, fixture.fresh);
      return fixture.fresh;
    case "stale":
      await Bun.write(fixture.indexPath, fixture.stale);
      return fixture.stale;
    case "missing":
      await rm(fixture.indexPath, { force: true });
      return undefined;
    default:
      return state satisfies never;
  }
};

/** Why a sample doesn't count, or undefined when it ran the intended command and rebuilt nothing. */
const sampleProblem = (benchCase: BenchCase, stdout: string, rebuilt: boolean): string | undefined => {
  if (rebuilt) return "the command index was rebuilt";
  if ("offers" in benchCase.ran) {
    const [header, ...candidates] = stdout.trimEnd().split("\n");
    const offered = candidates.map((line) => line.split("\t", 1)[0]);
    return header === "lando-completion 1 none" && offered.join() === benchCase.ran.offers.join()
      ? undefined
      : `it replied ${JSON.stringify(stdout.slice(0, 200))}`;
  }
  let envelope: {
    readonly command?: unknown;
    readonly ok?: unknown;
    readonly result?: { readonly target?: { readonly canonicalId?: unknown } };
  };
  try {
    envelope = JSON.parse(stdout);
  } catch {
    return `the output is not a JSON envelope: ${stdout.slice(0, 200)}`;
  }
  if (envelope.ok !== true) return `the command failed: ${stdout.slice(0, 200)}`;
  const ran = "help" in benchCase.ran ? envelope.result?.target?.canonicalId : envelope.command;
  const intended = "help" in benchCase.ran ? benchCase.ran.help : benchCase.ran.command;
  return ran === intended ? undefined : `it ran ${String(ran)}, not ${intended}`;
};

export const percentile95 = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.95))] ?? Number.NaN;
};

interface CaseSummary {
  readonly id: string;
  readonly argv: ReadonlyArray<string>;
  readonly state: IndexState;
  readonly coldMs: ReadonlyArray<number>;
  readonly warmMs: ReadonlyArray<number>;
  readonly warmP95Ms: number;
  readonly baselineWarmP95Ms: number;
  readonly maxAllowedWarmP95Ms: number;
}

const runCase = async (
  binary: string,
  fixture: Fixture,
  benchCase: BenchCase,
  counts: { readonly cold: number; readonly warm: number },
): Promise<{ readonly coldMs: number[]; readonly warmMs: number[] }> => {
  const sample = async () => {
    const before = await enter(fixture, benchCase.state);
    const argv = "offers" in benchCase.ran ? benchCase.argv : [...benchCase.argv, "--format=json"];
    const start = performance.now();
    const result = await run(binary, fixture, argv);
    const elapsed = performance.now() - start;
    if (result.exitCode !== 0)
      throw new Error(
        `${benchCase.id}: exit ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim()}`,
      );
    const problem = sampleProblem(
      benchCase,
      result.stdout,
      !sameBytes(before, await readIndex(fixture.indexPath)),
    );
    if (problem !== undefined) throw new Error(`${benchCase.id}: sample is invalid because ${problem}`);
    return elapsed;
  };
  const coldMs: number[] = [];
  for (let index = 0; index < counts.cold; index += 1) coldMs.push(await sample());
  const warmMs: number[] = [];
  for (let index = 0; index < counts.warm; index += 1) warmMs.push(await sample());
  return { coldMs, warmMs };
};

export const runBenchmark = async (
  options: Options,
  baseline: Baseline,
): Promise<ReadonlyArray<CaseSummary>> => {
  const sandbox = await mkdtemp(join(tmpdir(), "lando-alias-routing-bench-"));
  try {
    const fixture = await makeFixture(options.binary, sandbox);
    const summaries: CaseSummary[] = [];
    for (const benchCase of CASES) {
      const caseBaseline = baseline.cases[benchCase.id];
      const { coldMs, warmMs } = await runCase(options.binary, fixture, benchCase, {
        cold: baseline.coldRuns,
        warm: options.runs ?? caseBaseline?.warmRuns ?? baseline.warmRuns,
      });
      const baselineWarmP95Ms = caseBaseline?.baselineWarmP95Ms ?? Number.NaN;
      summaries.push({
        id: benchCase.id,
        argv: benchCase.argv,
        state: benchCase.state,
        coldMs,
        warmMs,
        warmP95Ms: percentile95(warmMs),
        baselineWarmP95Ms,
        maxAllowedWarmP95Ms: baselineWarmP95Ms * (1 + baseline.allowedRegressionPercent / 100),
      });
    }
    return summaries;
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
};

const formatMs = (value: number): string => `${value.toFixed(1)}ms`;

const main = async (): Promise<void> => {
  const options = parseArgs(Bun.argv.slice(2));
  const baseline = await readBaseline(options.baselinePath);
  const summaries = await runBenchmark(options, baseline);
  const over = summaries.filter((summary) => !(summary.warmP95Ms <= summary.maxAllowedWarmP95Ms));
  if (options.json) process.stdout.write(`${JSON.stringify({ ok: over.length === 0, cases: summaries })}\n`);
  else
    for (const summary of summaries)
      process.stdout.write(
        `${summary.id} (${summary.state} index, lando ${summary.argv.join(" ")}): warm p95 ${formatMs(summary.warmP95Ms)} (baseline ${formatMs(summary.baselineWarmP95Ms)}, regression budget ${formatMs(summary.maxAllowedWarmP95Ms)})\n`,
      );
  for (const summary of over)
    process.stderr.write(
      `command alias routing benchmark failed: ${summary.id} warm p95 ${formatMs(summary.warmP95Ms)} exceeded regression budget ${formatMs(summary.maxAllowedWarmP95Ms)}\n`,
    );
  if (over.length > 0) process.exitCode = 1;
};

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
