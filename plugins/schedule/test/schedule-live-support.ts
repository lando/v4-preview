import { expect } from "bun:test";
import { resolve } from "node:path";
import { InfoAppResult, StreamFrame } from "@lando/sdk/schema";
import { Schema } from "effect";

import { ScheduleListResult, ScheduleRunResult as ScheduleRunResultSchema } from "../src/schemas.ts";

/**
 * Debian with named users. Its image declares `STOPSIGNAL SIGWINCH` for Apache,
 * which the scheduler ignores, so this cell also proves a sidecar is not
 * stopped with its parent image's signal.
 */
export const DEBIAN_IMAGE = "php:8.3-apache";
/** No zone database, so this cell proves the scheduler times jobs with the zone data it carries. */
export const ALPINE_IMAGE = "alpine:3.22";
export const IMAGES = [DEBIAN_IMAGE, ALPINE_IMAGE] as const;

export interface ProviderCell {
  readonly id: "lando" | "docker";
  readonly label: string;
  readonly available: boolean;
  readonly missing: string;
  readonly env: NodeJS.ProcessEnv;
}

const cli = process.env.LANDO_SCENARIO_E2E_BINARY;
const sourceCli = [process.execPath, resolve(import.meta.dirname, "../../../core/bin/lando.ts")];
const command = cli === undefined ? sourceCli : [cli];

const inheritedEnv = (): NodeJS.ProcessEnv => {
  const { BUN_BE_BUN: _bun, DOCKER_HOST: _docker, LANDO_PROVIDER: _provider, ...rest } = process.env;
  return { ...rest, LANDO_TELEMETRY_ENABLED: "false" };
};

const dockerHost = (socket: string): string => (socket.includes("://") ? socket : `unix://${socket}`);

const podmanSocket = process.env.LANDO_TEST_PODMAN_SOCKET;
const dockerSocket = process.env.LANDO_TEST_DOCKER_SOCKET;

export const cells: ReadonlyArray<ProviderCell> = [
  {
    id: "lando",
    label: "managed lando",
    available: podmanSocket !== undefined && podmanSocket.length > 0,
    missing: "LANDO_TEST_PODMAN_SOCKET",
    env: inheritedEnv(),
  },
  {
    id: "docker",
    label: "docker",
    available: dockerSocket !== undefined && dockerSocket.length > 0,
    missing: "LANDO_TEST_DOCKER_SOCKET",
    env: {
      ...inheritedEnv(),
      LANDO_PROVIDER: "docker",
      ...(dockerSocket === undefined ? {} : { DOCKER_HOST: dockerHost(dockerSocket) }),
    },
  },
];

export interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Starts the CLI without waiting, for a caller that signals it. */
export const startCli = (cell: ProviderCell, cwd: string, argv: ReadonlyArray<string>, timeoutMs = 120_000) =>
  Bun.spawn([...command, ...argv], {
    cwd,
    env: cell.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });

export const runCli = async (
  cell: ProviderCell,
  cwd: string,
  argv: ReadonlyArray<string>,
  timeoutMs = 120_000,
): Promise<RunResult> => {
  const child = startCli(cell, cwd, argv, timeoutMs);
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

export const expectSuccess = (result: RunResult, what: string): RunResult => {
  expect(result.exitCode, `${what} failed (${result.exitCode})\n${result.stdout}\n${result.stderr}`).toBe(0);
  return result;
};

export const decodeLastLine = <A>(schema: Schema.Codec<A>, stdout: string, what: string): A => {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  try {
    return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(line);
  } catch (error) {
    throw new Error(`${what} did not return the expected JSON envelope: ${line}\n${String(error)}`);
  }
};

/**
 * `schedule:run` streams live, so `--format=json` is a frame sequence: the job's
 * output frames, then exactly one terminal `result` frame.
 */
export const decodeRunFrames = (stdout: string, what: string) => {
  const frames = stdout
    .trim()
    .split("\n")
    .map((line) => {
      try {
        return Schema.decodeUnknownSync(Schema.fromJsonString(StreamFrame))(line);
      } catch (error) {
        throw new Error(`${what} did not return stream frames: ${line}\n${String(error)}`);
      }
    });
  const terminal = frames.at(-1);
  expect(
    frames.filter((frame) => frame._tag === "result"),
    `${what} must end in exactly one result frame`,
  ).toHaveLength(1);
  if (terminal?._tag !== "result") throw new Error(`${what} did not end in a result frame`);
  return {
    envelope: Schema.decodeUnknownSync(RunEnvelope)(terminal.envelope),
    stdout: frames.flatMap((frame) => (frame._tag === "stdout" ? [frame.chunk] : [])).join(""),
  };
};

export const InfoEnvelope = Schema.Struct({ ok: Schema.Literal(true), result: InfoAppResult });
export const RunEnvelope = Schema.Struct({
  ok: Schema.Boolean,
  result: ScheduleRunResultSchema,
  error: Schema.optional(Schema.Struct({ exitCode: Schema.optional(Schema.Number) })),
});
export const ListEnvelope = Schema.Struct({ ok: Schema.Literal(true), result: ScheduleListResult });

/** `schedule:list` keyed by job name. */
export const listJobs = async (cell: ProviderCell, cwd: string, what: string) =>
  new Map(
    decodeLastLine(
      ListEnvelope,
      expectSuccess(
        await runCli(cell, cwd, ["schedule:list", "--format=json"]),
        `lando schedule:list ${what}`,
      ).stdout,
      "schedule:list",
    ).result.jobs.map((job) => [job.name, job]),
  );
export const LogsEnvelope = Schema.Struct({
  envelope: Schema.Struct({
    ok: Schema.Literal(true),
    result: Schema.Struct({
      lines: Schema.Array(
        Schema.Struct({ service: Schema.String, stream: Schema.String, line: Schema.String }),
      ),
    }),
  }),
});
export const StopEnvelope = Schema.Struct({
  ok: Schema.Literal(true),
  result: Schema.Struct({
    shutdownObservations: Schema.Array(
      Schema.Struct({ service: Schema.String, exitCode: Schema.optional(Schema.Number) }),
    ),
  }),
});

const pollFile = async (
  path: string,
  timeoutMs: number,
  what: string,
  ready: (text: string) => boolean,
): Promise<string> => {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const file = Bun.file(path);
    if (await file.exists()) {
      const text = await file.text();
      if (ready(text)) return text;
    }
    await Bun.sleep(500);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${what} at ${path}`);
};

/** Waits for a `touch` marker, whose content is always empty. */
export const waitForFile = async (path: string, timeoutMs: number, what: string): Promise<void> => {
  await pollFile(path, timeoutMs, what, () => true);
};

/**
 * Waits for an evidence file to hold text. A job's `> file` redirect creates the
 * file before the command writes, and the next tick truncates it again, so an
 * empty read means "not written yet".
 */
export const waitForText = (path: string, timeoutMs: number, what: string): Promise<string> =>
  pollFile(path, timeoutMs, what, (text) => text.length > 0);

export const reserveLoopbackPort = (): number => {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reservation.port;
  reservation.stop(true);
  if (port === undefined) throw new Error("Bun.serve did not assign a loopback port");
  return port;
};

export const infoFor = async (cell: ProviderCell, appRoot: string) => {
  const info = expectSuccess(
    await runCli(cell, appRoot, ["info", "--format=json"]),
    `lando info on ${cell.label}`,
  );
  return decodeLastLine(InfoEnvelope, info.stdout, `lando info on ${cell.label}`).result.services;
};

/** stdout of a command run in a service, which must succeed. */
export const execIn = async (
  cell: ProviderCell,
  appRoot: string,
  service: string,
  script: string,
): Promise<string> =>
  expectSuccess(
    await runCli(cell, appRoot, ["exec", service, "--", "sh", "-c", script]),
    `lando exec ${service} -- sh -c ${JSON.stringify(script)}`,
  ).stdout;

/** The scheduler's own record in a sidecar, as it wrote it. */
export const schedulerRecord = async (cell: ProviderCell, appRoot: string, sidecar: string) =>
  decodeLastLine(
    SchedulerRecord,
    await execIn(cell, appRoot, sidecar, "cat /tmp/lando-schedule-*/status.json"),
    `the ${sidecar} run record`,
  );
const SchedulerRecord = Schema.Struct({
  jobs: Schema.Record(Schema.String, Schema.Struct({ nextRun: Schema.optional(Schema.String) })),
});

export interface ProcessEntry {
  readonly pid: number;
  readonly comm: string;
  readonly state: string;
  readonly ppid: number;
}

/** Every process in a service's container, from `/proc/<pid>/stat`. */
export const processesIn = async (
  cell: ProviderCell,
  appRoot: string,
  service: string,
): Promise<ReadonlyArray<ProcessEntry>> =>
  (await execIn(cell, appRoot, service, 'for f in /proc/[0-9]*/stat; do cat "$f" 2>/dev/null; echo; done'))
    .split("\n")
    .flatMap((line) => {
      const match = /^(\d+) \((.*)\) (\S) (\d+) /u.exec(line);
      return match === null
        ? []
        : [{ pid: Number(match[1]), comm: match[2] ?? "", state: match[3] ?? "", ppid: Number(match[4]) }];
    });
