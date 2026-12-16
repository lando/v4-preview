import { type MountedEntry, mountedEntry } from "@lando/landofile/candidate-root";
import { FileNotFoundError, FilePermissionError } from "@lando/sdk/errors";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import type { FileStat, FileSystem } from "@lando/sdk/services";
import { type Context, Effect, Stream } from "effect";
import type { PlanningInputs } from "../planner/input-availability.ts";

type FileSystemShape = Context.Service.Shape<typeof FileSystem>;

const missing = (path: string) => new FileNotFoundError({ message: `File not found: ${path}`, path });
const readOnly = (path: string) =>
  new FilePermissionError({
    message: `Candidate files are read-only: ${path}`,
    path,
    remediation: "Lint a candidate without writing; write files only through recipe init.",
  });

const fileBytes = (path: string, entry: MountedEntry) =>
  entry.kind === "file" ? Effect.succeed(entry.bytes.slice()) : Effect.fail(missing(path));
const statOf = (path: string, entry: MountedEntry): Effect.Effect<FileStat, FileNotFoundError> => {
  switch (entry.kind) {
    case "file":
      return Effect.succeed({ size: entry.bytes.byteLength, mtimeMs: 0, isFile: true, isDirectory: false });
    case "directory":
      return Effect.succeed({ size: 0, mtimeMs: 0, isFile: false, isDirectory: true });
    case "missing":
      return Effect.fail(missing(path));
    default:
      return entry satisfies never;
  }
};

const REMEDIATION = "Lint the app after init to check files outside the generated app.";

interface RefusedRead {
  readonly path: string;
  /** The first lint stage the missing read affects. */
  readonly stage: "resolve" | "planning";
  /** The Landofile entry that needed it, when the refusing gate knew it. */
  readonly entry?: ValidationIssuePath;
}

/** Both the planner gate and the filesystem record refusals, even if callers swallow the failure. */
export const makeCandidateReads = () => {
  const refusals = new Map<string, RefusedRead>();
  let stage: RefusedRead["stage"] = "resolve";
  const record = (read: Omit<RefusedRead, "stage">) => {
    const known = refusals.get(read.path);
    if (known === undefined) refusals.set(read.path, { ...read, stage });
    else if (known.entry === undefined && read.entry !== undefined)
      refusals.set(read.path, { ...known, entry: read.entry });
  };
  // The failures this filesystem returned for refused reads: a read site recognizes its own
  // refusal by identity, never by what a message says.
  const refusalFailures = new WeakSet<object>();
  const notRead = (path: string) => {
    record({ path });
    const failure = new FilePermissionError({
      message: `Candidate lint does not read ${path}: it is outside the candidate.`,
      path,
      remediation: REMEDIATION,
    });
    refusalFailures.add(failure);
    return failure;
  };
  const text = (path: string, entry: MountedEntry) =>
    Effect.map(fileBytes(path, entry), (bytes) => new TextDecoder().decode(bytes));
  const mounted =
    <A, E>(local: (path: string, entry: MountedEntry) => Effect.Effect<A, E>) =>
    (path: string): Effect.Effect<A, E | FilePermissionError> => {
      const entry = mountedEntry(path);
      return entry === undefined ? Effect.fail(notRead(path)) : local(path, entry);
    };
  const refused = (path: string) =>
    Effect.fail(mountedEntry(path) === undefined ? notRead(path) : readOnly(path));
  const fileSystem: FileSystemShape = {
    read: (path) => {
      const entry = mountedEntry(path);
      return entry === undefined ? Stream.fail(notRead(path)) : Stream.fromEffect(fileBytes(path, entry));
    },
    readText: mounted(text),
    readFile: mounted(text),
    exists: mounted((_path, entry) => Effect.succeed(entry.kind !== "missing")),
    stat: mounted(statOf),
    lstat: mounted(statOf),
    readDir: mounted((path, entry) =>
      entry.kind === "directory" ? Effect.succeed(entry.names) : Effect.fail(missing(path)),
    ),
    write: refused,
    append: refused,
    writeAtomic: refused,
    writeFile: refused,
    mkdir: refused,
    remove: refused,
  };
  const inputs: Context.Service.Shape<typeof PlanningInputs> = {
    offers: (path) => mountedEntry(path) !== undefined,
    refused: record,
    remediation: REMEDIATION,
  };
  return {
    fileSystem,
    inputs,
    enterPlanning: () => {
      stage = "planning";
    },
    refusals: (): readonly RefusedRead[] => [...refusals.values()],
    isRefusal: (failure: unknown): boolean =>
      typeof failure === "object" && failure !== null && refusalFailures.has(failure),
  };
};
