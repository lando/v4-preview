#!/usr/bin/env bun
import { open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import {
  type HistoryEvidence,
  MAX_MATCHES,
  MAX_RUNS,
  historyFileQuery,
  parseBunTestLog,
  parseHistoryManifest,
  parseHistoryTimings,
  renderTestHistory,
  selectHistoryJobs,
} from "./ci-test-history-data.ts";
import { parseTestTimings } from "./test-timing-data.ts";

const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const usage =
  "Usage: bun run scripts/ci-test-history.ts <test file or name> --input <manifest.json> [--runs <1-100>] [--baseline <timings.json>]";

const optionsFrom = (args: readonly string[]) => {
  const query = args[0];
  if (query === undefined || query.trim() === "" || query.startsWith("--") || query.length > 512)
    throw new Error(usage);
  let input: string | undefined;
  let baseline: string | undefined;
  let runs = 20;
  const seen = new Set<string>();
  for (let index = 1; index < args.length; index += 2) {
    const option = args[index];
    const value = args[index + 1];
    if (!option || !value || value.startsWith("--") || seen.has(option)) throw new Error(usage);
    seen.add(option);
    if (option === "--input") input = value;
    else if (option === "--baseline") baseline = value;
    else if (option === "--runs") runs = Number(value);
    else throw new Error(usage);
  }
  if (!input || !Number.isSafeInteger(runs) || runs < 1 || runs > MAX_RUNS) throw new Error(usage);
  return { query, input, baseline, runs };
};

const missingFile = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

const beneath = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== "" && !isAbsolute(rel) && !rel.split(/[\\/]/).includes("..");
};

const readBudget = () => {
  let remaining = MAX_TOTAL_BYTES;
  return async (path: string, maxBytes = MAX_FILE_BYTES): Promise<string> => {
    const limit = Math.min(remaining, maxBytes);
    // Reject non-regular files before opening; input is a finite local snapshot.
    const info = await stat(path);
    if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
    if (info.size > limit) throw new Error(`Input size limit exceeded: ${path}`);
    const file = await open(path, "r");
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.size !== info.size)
        throw new Error(`Input changed before read: ${path}`);
      const buffer = Buffer.alloc(info.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, null);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== info.size) throw new Error(`Input changed during read: ${path}`);
      remaining -= offset;
      return buffer.subarray(0, offset).toString("utf8");
    } finally {
      await file.close();
    }
  };
};

export const readTestHistory = async (args: readonly string[]): Promise<string> => {
  const { query, input, baseline, runs } = optionsFrom(args);
  const read = readBudget();
  const manifestPath = await realpath(input);
  const root = dirname(manifestPath);
  const jobs = selectHistoryJobs(
    parseHistoryManifest(JSON.parse(await read(manifestPath, MAX_MANIFEST_BYTES))),
    runs,
  );
  const expected =
    baseline === undefined
      ? undefined
      : { files: parseTestTimings(JSON.parse(await read(baseline)), baseline), label: baseline };
  const evidence: HistoryEvidence[] = [];
  const target = historyFileQuery(query);
  let remainingMatches = MAX_MATCHES;
  for (const job of jobs) {
    const missing: string[] = [];
    const source = async (path: string | undefined, label: string): Promise<string | undefined> => {
      if (path === undefined) {
        missing.push(`no ${label} supplied`);
        return undefined;
      }
      const candidate = resolve(root, path);
      if (isAbsolute(path) || !beneath(root, candidate))
        throw new Error(`Job ${job.jobId}: source must be beneath the manifest directory.`);
      try {
        const actual = await realpath(candidate);
        if (!beneath(root, actual))
          throw new Error(`Job ${job.jobId}: source must be beneath the manifest directory.`);
        return await read(actual);
      } catch (error) {
        if (!missingFile(error)) throw error;
        missing.push(`${label} unavailable`);
        return undefined;
      }
    };
    const log = await source(job.log, "log");
    const timing = await source(job.timings, "timing artifact");
    const timings = timing === undefined ? undefined : parseHistoryTimings(JSON.parse(timing), job);
    if (target !== undefined && timings?.has(target)) remainingMatches--;
    if (remainingMatches < 0)
      throw new Error(`More than ${MAX_MATCHES} matches; narrow the query or run limit.`);
    const parsedLog =
      log === undefined
        ? undefined
        : parseBunTestLog(log, { expectedJob: job.jobName, query, maxMatches: remainingMatches });
    if (parsedLog?.recognized === 0) missing.push("no recognizable Bun test results in log");
    if (parsedLog?.incomplete) missing.push("log contains incomplete or unrecognized Bun test evidence");
    const tests = parsedLog?.tests;
    remainingMatches -= tests?.length ?? 0;
    evidence.push({
      job,
      ...(tests === undefined ? {} : { tests }),
      ...(timings === undefined ? {} : { timings }),
      missing,
    });
  }
  return renderTestHistory(query, evidence, expected);
};

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") console.log(usage);
  else {
    try {
      console.log(await readTestHistory(args));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
