import { type UiDocument, uiDocument, uiKv, uiSection, uiTable } from "@lando/sdk/ui";
import { ByteSize, DateTime } from "effect";

import { NO_PROFILES_HINT } from "./profiler.ts";
import { safeText } from "./safe-text.ts";
import type {
  ProfileCall,
  ProfileListResult,
  ProfileRun,
  ProfileShowResult,
  ProfileSort,
} from "./schemas.ts";

const threeDigits = (value: number): string => (value >= 100 ? value.toFixed(0) : value.toPrecision(3));

export const formatMicroseconds = (microseconds: number): string => {
  const size = Math.abs(microseconds);
  const sign = microseconds < 0 ? "-" : "";
  if (size < 1000) return `${sign}${size} µs`;
  // 999.5 ms and above would round to 1000 ms.
  return size < 999_500
    ? `${sign}${threeDigits(size / 1000)} ms`
    : `${sign}${threeDigits(size / 1_000_000)} s`;
};

const formatBytes = (bytes: number): string =>
  `${bytes < 0 ? "-" : ""}${ByteSize.format(ByteSize.bytes(Math.abs(bytes)))}`;

const formatAge = (startedAt: string, nowMs: number): string => {
  const seconds = Math.max(
    0,
    Math.floor((nowMs - DateTime.toEpochMillis(DateTime.makeUnsafe(startedAt))) / 1000),
  );
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
};

/** The collector stores the method `CLI` for a script, whose name says enough. */
const isScript = ({ method }: ProfileRun): boolean => method === "CLI";

const requestText = (run: ProfileRun): string =>
  safeText(isScript(run) || run.method === undefined ? run.url : `${run.method} ${run.url}`);

const right = (label: string) => ({ label, align: "right" }) as const;

// The app's own text goes in the last column, the only one the terminal renderer wraps, so a long
// URL or class name never pushes the numbers out of line.
export const buildProfileListDocument = (result: ProfileListResult, nowMs: number): UiDocument =>
  uiDocument({
    title: "Profiles",
    tone: "info",
    blocks: [
      uiTable(
        ["ID", right("AGE"), right("WALL"), right("CPU"), right("PEAK"), "REQUEST OR SCRIPT"],
        result.runs.map((run) => [
          safeText(run.id),
          formatAge(run.startedAt, nowMs),
          formatMicroseconds(run.wallMicroseconds),
          formatMicroseconds(run.cpuMicroseconds),
          formatBytes(run.peakMemoryBytes),
          requestText(run),
        ]),
        { empty: `No profiles yet. ${NO_PROFILES_HINT}` },
      ),
    ],
    ...(result.runs.length === 0
      ? {}
      : {
          nextSteps: ["lando profile:show <id>"],
          footer: `${result.runs.length} of ${result.total} ${result.total === 1 ? "run" : "runs"}, newest first`,
        }),
  });

const SORT_TEXT = {
  self: "self wall time",
  wall: "inclusive wall time",
  cpu: "self CPU time",
  memory: "self memory",
  calls: "calls",
} as const satisfies Record<ProfileSort, string>;

const callTable = (calls: ReadonlyArray<ProfileCall>, empty: string) =>
  uiTable(
    [right("WALL"), right("CALLS"), "FUNCTION"],
    calls.map((call) => [formatMicroseconds(call.wallMicroseconds), String(call.calls), safeText(call.name)]),
    { empty },
  );

export const buildProfileShowDocument = (result: ProfileShowResult, nowMs: number): UiDocument => {
  const { run, callers, callees } = result;
  const oneFunction = callers !== undefined && callees !== undefined;
  return uiDocument({
    title: `Profile ${safeText(run.id)}`,
    tone: "info",
    blocks: [
      uiKv([
        { label: isScript(run) ? "Script" : "Request", value: requestText(run) },
        { label: "Started", value: `${run.startedAt} (${formatAge(run.startedAt, nowMs)} ago)` },
        { label: "Wall time", value: formatMicroseconds(run.wallMicroseconds) },
        { label: "CPU time", value: formatMicroseconds(run.cpuMicroseconds) },
        { label: "Peak memory", value: formatBytes(run.peakMemoryBytes) },
        { label: "Calls", value: `${result.totalCalls} to ${result.totalFunctions} functions` },
      ]),
      uiTable(
        [right("SELF"), right("WALL"), right("SELF CPU"), right("SELF MEM"), right("CALLS"), "FUNCTION"],
        result.functions.map((entry) => [
          formatMicroseconds(entry.selfWallMicroseconds),
          formatMicroseconds(entry.wallMicroseconds),
          formatMicroseconds(entry.selfCpuMicroseconds),
          formatBytes(entry.selfMemoryBytes),
          String(entry.calls),
          safeText(entry.name),
        ]),
      ),
    ],
    ...(oneFunction
      ? {
          sections: [
            uiSection("Called by", [callTable(callers, "Nothing. The run starts here.")]),
            uiSection("Calls to", [callTable(callees, "No other function.")]),
          ],
          footer: `${callers.length} of ${result.totalCallers} callers and ${callees.length} of ${result.totalCallees} called functions, by wall time`,
        }
      : {
          nextSteps: [`lando profile:show ${safeText(run.id)} --function '<name>'`],
          footer: `${result.functions.length} of ${result.totalFunctions} functions, by ${SORT_TEXT[result.sort]}`,
        }),
  });
};
