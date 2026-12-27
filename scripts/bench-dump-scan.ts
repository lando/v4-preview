#!/usr/bin/env bun
/**
 * Database dump scan benchmark.
 *
 * Streams a generated multi-gigabyte `mysqldump` file through the adjusted import pipeline into the
 * same private stage `db:import` uses, and reports throughput, CPU time, and peak memory. Three
 * dumps cover the shapes that cost most: `rows` (extended INSERTs), `escapes` (every value full of
 * escapes and quotes), and `short` (one small INSERT per row). Each ends with a table whose
 * collation has to change, so a scan that gives up early shows as `rewrites: 0`.
 *
 * `--repo <path>` measures the generated dumps with that checkout's own `scripts/bench-dump-scan.ts`.
 * The checkout must contain the benchmark and have its dependencies installed. `--no-scan` stages
 * the same bytes directly, which is the ceiling. Numbers are for reading, not a gate:
 * they depend on the disk under `--dir`.
 *
 *   bun run bench:dump-scan -- --size-gb 2 [--repo <path>] [--no-scan] [--dir <path>]
 */
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { stageVerifiedStream } from "@lando/data-mover/staged-stream";
import { Effect, Stream } from "effect";
import { makeMysqlDumpAdjuster } from "../plugins/sql/src/dump-adjustments.ts";
import { adjustDumpStream } from "../plugins/sql/src/dump-file.ts";
import { dumpCompleteness } from "../plugins/sql/src/families.ts";
import { parseMysqlServer } from "../plugins/sql/src/mysql-collations.ts";

const MIB = 1024 * 1024;
const SOURCE = "utf8mb4_0900_ai_ci";
const TARGET = "utf8mb4_uca1400_nopad_ai_ci";
/** What MariaDB 10.11 answers when an import asks it to describe itself, cut to a few collations. */
const SERVER_ANSWER = [
  "server\t10.11.20-MariaDB\tSTRICT_TRANS_TABLES\tutf8mb3",
  "collation\tlatin1_swedish_ci\tlatin1",
  ...["utf8mb4_general_ci", "utf8mb4_bin", TARGET].map((name) => `collation\t${name}\tutf8mb4`),
  "",
].join("\n");

const PROLOGUE =
  "-- MySQL dump 10.13  Distrib 8.4.13\n/*!50503 SET NAMES utf8mb4 */;\n" +
  "/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;\n";
const EPILOGUE = `CREATE TABLE \`last\` (\`id\` int) DEFAULT CHARSET=utf8mb4 COLLATE=${SOURCE};\n-- Dump completed\n`;

const rows = {
  rows: (id: number) =>
    `(${id},'user${id}@example.com','The quick brown fox jumps over the lazy dog, again and again; it''s fine.',${id * 7},'2026-12-21 10:00:00',NULL)`,
  escapes: (id: number) =>
    `(${id},'{\\"a\\":\\"b\\\\\\\\c\\",\\"d\\":[\\"\\'e\\'\\",\\"\\\\n\\"]}\\r\\n','\\'\\'\\"\\"\\\\\\\\;\\0\\'--')`,
  short: (id: number) => `(${id},'x',${id})`,
} as const;
type Shape = keyof typeof rows;
const shapes: ReadonlyArray<Shape> = ["rows", "escapes", "short"];

/** About 16 MiB of whole statements, repeated to reach the wanted size. */
const block = (shape: Shape): Buffer => {
  const statements: string[] = [];
  const perStatement = shape === "short" ? 1 : 6000;
  for (let id = 0, size = 0; size < 16 * MIB; ) {
    const values = Array.from({ length: perStatement }, () => rows[shape](id++));
    const statement = `INSERT INTO \`t\` VALUES ${values.join(",")};\n`;
    statements.push(statement);
    size += statement.length;
  }
  return Buffer.from(statements.join(""));
};

const writeDump = async (path: string, shape: Shape, sizeBytes: number): Promise<void> => {
  const file = await open(path, "w");
  try {
    const body = block(shape);
    await file.write(PROLOGUE);
    for (let written = 0; written < sizeBytes; written += body.length) await file.write(body);
    await file.write(EPILOGUE);
  } finally {
    await file.close();
  }
};

const measure = async (path: string, stagingDir: string, scan: boolean) => {
  const server = parseMysqlServer(SERVER_ANSWER);
  const adjuster = scan
    ? makeMysqlDumpAdjuster(
        "mariadb",
        server === undefined ? undefined : { service: "db", database: "app", server },
      )
    : undefined;
  const { size } = await stat(path);
  const dump = Bun.file(path).stream();
  const stream = Stream.fromReadableStream({ evaluate: () => dump, onError: (cause) => cause });
  const body =
    adjuster === undefined
      ? stream
      : adjustDumpStream(stream, adjuster, {
          label: path,
          rule: dumpCompleteness("mariadb"),
          remediation: {
            empty: "Generate a new benchmark dump.",
            truncated: "Generate a new benchmark dump.",
          },
        });
  const cpu = process.cpuUsage();
  const started = performance.now();
  await Effect.runPromise(
    Effect.scoped(
      stageVerifiedStream({
        body,
        transferStagingDir: stagingDir,
        prefix: "bench",
        privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
      }),
    ),
  );
  const seconds = (performance.now() - started) / 1000;
  const { user, system } = process.cpuUsage(cpu);
  return {
    mibPerSecond: Math.round(size / MIB / seconds),
    seconds: Number(seconds.toFixed(2)),
    cpuSeconds: Number(((user + system) / 1e6).toFixed(2)),
    peakRssMib: Math.round(process.resourceUsage().maxRSS / (process.platform === "darwin" ? MIB : 1024)),
    rewrites: (adjuster?.adjustments() ?? []).filter((entry) => entry.kind === "collation").length,
  };
};

const { values: options } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "size-gb": { type: "string", default: "2" },
    repo: { type: "string", default: resolve(import.meta.dirname, "..") },
    "no-scan": { type: "boolean", default: false },
    dir: { type: "string", default: tmpdir() },
    /** Internal: measure one prepared dump in this process, so peak memory is that dump's own. */
    measure: { type: "string" },
  },
});

if (options.measure === undefined) {
  const repo = resolve(options.repo);
  const benchmark = join(repo, "scripts", "bench-dump-scan.ts");
  if (!(await Bun.file(benchmark).exists())) {
    throw new Error(`Missing benchmark at ${benchmark}. --repo must point to a checkout containing it.`);
  }
  const directory = await mkdtemp(resolve(options.dir, "lando-dump-scan-"));
  try {
    for (const shape of shapes) {
      const path = join(directory, `${shape}.sql`);
      await writeDump(path, shape, Number(options["size-gb"]) * 1024 * MIB);
      const child = Bun.spawnSync(
        [process.execPath, benchmark, `--measure=${path}`, ...(options["no-scan"] ? ["--no-scan"] : [])],
        { cwd: repo, stderr: "inherit" },
      );
      if (!child.success) throw new Error(`Measuring ${shape} failed.`);
      console.log(JSON.stringify({ dump: shape, ...JSON.parse(child.stdout.toString()) }));
      await rm(path);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
} else {
  const stagingDir = `${options.measure}-stage`;
  console.log(JSON.stringify(await measure(options.measure, stagingDir, !options["no-scan"])));
}
