#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ROOT_ENV_VARIABLES, suppliedRootEnvVariables } from "@lando/paths/overlay";
import { type Pair, judge, summarizePairs } from "./bench-paired-stats.ts";

const usage = `Usage: bun run bench:paired --base <argv JSON> --candidate <argv JSON> --budget-ms X
  [--pairs N (default 60)] [--warmups N (default 5)] [--control]
  [--cwd DIR] [--env KEY=VALUE ...] [--expect-stdout REGEX] [--json]`;

// JSON argv only: a shell string would time the shell too, and an interrupt reaches the shell, not its command.
export const commandArgv = (raw: string | undefined, flag: string): string[] => {
  let argv: unknown;
  try {
    argv = raw === undefined ? undefined : JSON.parse(raw);
  } catch {
    argv = undefined;
  }
  if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === "string") || !argv[0]) {
    throw new TypeError(
      `${flag} requires a JSON string array starting with an executable, such as '["lando","version"]'`,
    );
  }
  return argv;
};

const optionsFromArgs = () => {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      candidate: { type: "string" },
      pairs: { type: "string", default: "60" },
      warmups: { type: "string", default: "5" },
      "budget-ms": { type: "string" },
      control: { type: "boolean" },
      cwd: { type: "string" },
      env: { type: "string", multiple: true },
      "expect-stdout": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return;
  const pairs = Number(values.pairs);
  const warmups = Number(values.warmups);
  const budgetMs = Number(values["budget-ms"]);
  if (!Number.isSafeInteger(pairs) || pairs < 2) throw new RangeError("--pairs must be an integer >= 2");
  if (!values.warmups.trim() || !Number.isSafeInteger(warmups) || warmups < 0)
    throw new RangeError("--warmups must be a nonnegative integer");
  if (!values["budget-ms"]?.trim() || !Number.isFinite(budgetMs) || budgetMs < 0)
    throw new RangeError("--budget-ms requires a nonnegative finite number");
  const overrides = Object.fromEntries<string>(
    (values.env ?? []).map((entry) => {
      const split = entry.indexOf("=");
      if (split < 1) throw new TypeError("--env requires KEY=VALUE");
      return [entry.slice(0, split), entry.slice(split + 1)];
    }),
  );
  return {
    base: commandArgv(values.base, "--base"),
    candidate: commandArgv(values.candidate, "--candidate"),
    pairs,
    warmups,
    budgetMs,
    overrides,
    control: values.control,
    json: values.json,
    cwd: values.cwd ?? process.cwd(),
    expectStdout: values["expect-stdout"] === undefined ? undefined : new RegExp(values["expect-stdout"]),
  };
};

type Options = NonNullable<ReturnType<typeof optionsFromArgs>>;

const sideEnv = (dir: string, overrides: Record<string, string>) => {
  const inherited = Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("LANDO_"));
  const env = { ...Object.fromEntries(inherited), ...overrides };
  const supplied = suppliedRootEnvVariables(overrides);
  for (const [slot, key] of Object.entries(ROOT_ENV_VARIABLES)) {
    if (supplied.includes(key)) continue;
    env[key] = join(dir, slot);
    mkdirSync(env[key], { recursive: true });
  }
  return env;
};

let running: ReturnType<typeof Bun.spawn> | undefined;
const interruption = new AbortController();
class Interrupted extends Error {}

const measure = async (options: Options, dir: string, right: string[]) => {
  const side = (name: string, cmd: string[]) => {
    const env = sideEnv(join(dir, name), options.overrides);
    return async () => {
      if (interruption.signal.aborted) throw new Interrupted();
      const start = performance.now();
      const child = Bun.spawn({
        cmd,
        cwd: options.cwd,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      running = child;
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const elapsed = performance.now() - start;
      running = undefined;
      if (interruption.signal.aborted) throw new Interrupted();
      if (child.exitCode !== 0) {
        throw new Error(
          `${name} (${cmd.join(" ")}) exited ${child.signalCode ?? child.exitCode}: ${stderr.trim()}`,
        );
      }
      if (options.expectStdout && !options.expectStdout.test(stdout)) {
        throw new Error(`${name} (${cmd.join(" ")}) stdout did not match ${options.expectStdout}`);
      }
      return elapsed;
    };
  };
  const base = side("base", options.base);
  const candidate = side("candidate", right);
  const samples: Pair[] = [];
  for (let i = -options.warmups; i < options.pairs; i++) {
    const pair =
      i % 2 === 0
        ? { base: await base(), candidate: await candidate() }
        : { candidate: await candidate(), base: await base() };
    if (i >= 0) samples.push(pair);
  }
  return summarizePairs(samples);
};

const report = (
  options: Options,
  comparison: ReturnType<typeof summarizePairs>,
  control?: typeof comparison,
) => {
  const verdict = judge(comparison.ci95Ms, options.budgetMs, control?.ci95Ms);
  const hint = verdict === "inconclusive" ? "Rerun with more pairs (--pairs N)." : undefined;
  if (options.json) {
    console.log(JSON.stringify({ comparison, control, budgetMs: options.budgetMs, verdict, hint }));
  } else {
    for (const [side, stats] of [
      ["base", comparison.base],
      ["candidate", comparison.candidate],
    ] as const) {
      console.log(
        `${side}: mean ${stats.meanMs.toFixed(3)}, median ${stats.medianMs.toFixed(3)}, min ${stats.minMs.toFixed(3)} ms`,
      );
    }
    const delta = (summary: typeof comparison) =>
      `${summary.deltaMs.toFixed(3)} ms (95% CI [${summary.ci95Ms.map((v) => v.toFixed(3)).join(", ")}] ms, ${summary.pairs} pairs)`;
    console.log(`candidate - base: ${delta(comparison)}`);
    if (control) console.log(`A/A control: ${delta(control)}`);
    console.log(`${verdict} (budget ${options.budgetMs} ms)${hint ? `. ${hint}` : ""}`);
  }
  return { pass: 0, fail: 1, inconclusive: 2 }[verdict];
};

const run = async (options: Options) => {
  const dir = mkdtempSync(join(tmpdir(), "lando-bench-paired-"));
  // Interrupting a long run must still remove the roots the timed commands wrote to.
  const interrupted = async (signal: NodeJS.Signals) => {
    interruption.abort();
    const child = running;
    child?.kill(signal);
    if (child) await Promise.race([child.exited, Bun.sleep(5_000)]);
    child?.kill("SIGKILL");
    try {
      rmSync(dir, { recursive: true, force: true });
    } finally {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    }
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    const comparison = await measure(options, join(dir, "ab"), options.candidate);
    const control = options.control ? await measure(options, join(dir, "aa"), options.base) : undefined;
    return report(options, comparison, control);
  } finally {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    rmSync(dir, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  let options: Options | undefined;
  try {
    options = optionsFromArgs();
    if (!options) console.log(usage);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error, `\n${usage}`);
    process.exitCode = 64;
  }
  if (options) {
    try {
      process.exitCode = await run(options);
    } catch (error) {
      // The signal handler removes the roots and re-raises the signal.
      if (!(error instanceof Interrupted)) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 3;
      }
    }
  }
}
