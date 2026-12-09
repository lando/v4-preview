#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ROOT_ENV_VARIABLES, suppliedRootEnvVariables } from "@lando/paths/overlay";
import { type Pair, judge, summarizePairs } from "./bench-paired-stats.ts";

const usage = `Usage: bun run bench:paired --base <argv JSON or shell command> --candidate <command> --budget-ms X
  [--pairs N (default 60)] [--warmups N (default 5)] [--control]
  [--cwd DIR] [--env KEY=VALUE ...] [--expect-stdout REGEX] [--json]`;

const command = (raw: string | undefined, flag: string): string[] => {
  if (!raw?.trim()) throw new TypeError(`${flag} requires a command`);
  if (!raw.trimStart().startsWith("[")) {
    return process.platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", raw] : ["sh", "-c", raw];
  }
  const argv: unknown = JSON.parse(raw);
  if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === "string") || !argv[0]) {
    throw new TypeError(`${flag} requires a JSON string array starting with an executable`);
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
    base: command(values.base, "--base"),
    candidate: command(values.candidate, "--candidate"),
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

const measure = (options: Options, dir: string, right: string[]) => {
  const side = (name: string, cmd: string[]) => {
    const env = sideEnv(join(dir, name), options.overrides);
    return () => {
      const start = performance.now();
      const child = Bun.spawnSync({
        cmd,
        cwd: options.cwd,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const elapsed = performance.now() - start;
      if (!child.success) {
        throw new Error(
          `${name} (${cmd.join(" ")}) exited ${child.signalCode ?? child.exitCode}: ${child.stderr.toString().trim()}`,
        );
      }
      if (options.expectStdout && !options.expectStdout.test(child.stdout.toString())) {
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
      i % 2 === 0 ? { base: base(), candidate: candidate() } : { candidate: candidate(), base: base() };
    if (i >= 0) samples.push(pair);
  }
  return summarizePairs(samples);
};

const run = (options: Options) => {
  const dir = mkdtempSync(join(tmpdir(), "lando-bench-paired-"));
  try {
    const comparison = measure(options, join(dir, "ab"), options.candidate);
    const control = options.control ? measure(options, join(dir, "aa"), options.base) : undefined;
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
  } finally {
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
      process.exitCode = run(options);
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 3;
    }
  }
}
