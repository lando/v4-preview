import { join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { ManagedFileError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import {
  AbsolutePath,
  type AppPlanBase,
  type ManagedFile,
  PortablePath,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  EventService,
  FileSystem,
  type FileSystem as FileSystemShape,
  ManagedFileService,
} from "@lando/sdk/services";
import { DateTime, Effect, Option } from "effect";
import { markStartMutation } from "../operations/start-incomplete-notice.ts";
import { dotenvFilesForPlan } from "../planner/dotenv.ts";

export const DOTENV_BLOCK_NOTICE =
  "Lando rewrites this block from the app's Landofile on every start. Put your own settings below it; later lines win.";

const DOTENV_OWNER = "lando:dotenv";

// Keep the managed-file service's conflict and I/O advice; add context only when
// the dotenv destination or its seed changes the remedy.
const remediationFor = (
  error: ManagedFileError,
  file: string,
  service: string,
  seed: string | undefined,
): string => {
  const failing = error.path ?? file;
  const seedPath =
    seed !== undefined && (failing === seed || failing.endsWith(`/${seed}`)) ? seed : undefined;
  switch (error.reason) {
    case "path":
      return seedPath === undefined
        ? `services.${service}.dotenv.file (${file}) must be a regular file inside the app root; Lando does not write through a link that leaves it. Point it at a path inside the app, or remove dotenv and set the values yourself.`
        : `services.${service}.dotenv.seed (${seedPath}) must be a regular file inside the app root; Lando does not read through a link that leaves it. Point it at a path inside the app, or remove dotenv.seed.`;
    case "decode":
      return `${failing} is not valid UTF-8 text; Lando only edits UTF-8 dotenv files.`;
    case "format":
      return `services.${service}.dotenv cannot be written to ${file}. Check the declared values, then run the command again.`;
    case "conflict":
    case "io":
      return error.remediation;
  }
};

const dotenvError = (
  error: ManagedFileError,
  file: string,
  service: string,
  seed: string | undefined,
): ManagedFileError =>
  new ManagedFileError({
    reason: error.reason,
    operation: error.operation,
    path: error.path ?? file,
    cause: error,
    remediation: remediationFor(error, file, service, seed),
  });

const dotenvEntry = (
  file: ReturnType<typeof dotenvFilesForPlan>[number],
  appRoot: string,
  retire: boolean,
): ManagedFile => ({
  id: `${DOTENV_OWNER}:${file.file}`,
  owner: DOTENV_OWNER,
  path: PortablePath.make(file.file),
  base: AbsolutePath.make(appRoot),
  mode: "block",
  format: "env",
  marker: "dotenv",
  content: { kind: "structured", data: retire ? {} : file.values },
  onConflict: "overwrite",
  ensureBlock: retire
    ? { retire: true }
    : {
        notice: DOTENV_BLOCK_NOTICE,
        ...(file.seed === undefined ? {} : { seed: PortablePath.make(file.seed) }),
      },
});

/**
 * Whether two app-relative paths name one file on this host. A missing
 * counterpart is a distinct path; when the host reports inode 0 (Windows), the
 * case-insensitive spelling is the only identity it offers.
 */
const sharesFileIdentity = (
  fileSystem: FileSystemShape["Service"],
  appRoot: string,
  left: string,
  right: string,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const exists = (relPath: string) => fileSystem.exists(join(appRoot, relPath));
    if (!(yield* exists(left)) || !(yield* exists(right))) return false;
    const [leftStat, rightStat] = yield* Effect.all([
      fileSystem.stat(join(appRoot, left)),
      fileSystem.stat(join(appRoot, right)),
    ]);
    const comparable =
      leftStat.ino !== undefined && rightStat.ino !== undefined && leftStat.ino !== 0 && rightStat.ino !== 0;
    return comparable ? leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino : true;
  }).pipe(Effect.catch(() => Effect.succeed(false)));

/**
 * Reconcile every dotenv file the plan declares before any container exists:
 * one fenced block per file, holding the merged values of every service that
 * names it. Files are reconciled one at a time so a committed file is reported
 * even when a later file fails. Scratch and global apps never get here.
 */
export const reconcileDotenvFiles = Effect.fn("AppOperation.reconcileDotenvFiles")(function* (
  plan: AppPlanBase,
  applied?: AppPlanBase,
) {
  const files = dotenvFilesForPlan(plan);
  const appRoot = planAppIdentity(plan).appRoot;
  const declared = new Set(files.map((file) => file.file));
  const byFoldedPath = new Map(files.map((file) => [file.file.toLowerCase(), file.file]));
  const fileSystem = yield* Effect.serviceOption(FileSystem);
  const retired: Array<ReturnType<typeof dotenvFilesForPlan>[number]> = [];
  for (const candidate of applied === undefined ? [] : dotenvFilesForPlan(applied)) {
    if (declared.has(candidate.file)) continue;
    const sameSpellingOtherCase = byFoldedPath.get(candidate.file.toLowerCase());
    // A move that changes only letter case may be the same file on a
    // case-insensitive host. Retire it only when the host proves a distinct file.
    if (
      sameSpellingOtherCase !== undefined &&
      sameSpellingOtherCase !== candidate.file &&
      (Option.isNone(fileSystem) ||
        (yield* sharesFileIdentity(fileSystem.value, appRoot, candidate.file, sameSpellingOtherCase)))
    )
      continue;
    retired.push(candidate);
  }
  const [first] = files.length === 0 ? retired : files;
  if (first === undefined) return;
  const managedFile = yield* Effect.serviceOption(ManagedFileService);
  if (Option.isNone(managedFile)) {
    const service = first.services[0] ?? "this app";
    return yield* Effect.fail(
      new ManagedFileError({
        reason: "io",
        operation: "apply",
        path: first.file,
        remediation:
          files.length === 0
            ? "This app applied dotenv files earlier, but ManagedFileService is not available in this runtime to remove their blocks."
            : `This app declares services.${service}.dotenv, but ManagedFileService is not available in this runtime.`,
      }),
    );
  }
  const events = yield* Effect.serviceOption(EventService);
  for (const file of files) {
    const service = file.services[0] ?? "this app";
    const entry = dotenvEntry(file, appRoot, false);
    const mapFailure = (error: ManagedFileError): ManagedFileError =>
      dotenvError(error, file.file, service, file.seed);
    const planned = yield* managedFile.value.plan([entry]).pipe(mapFailures(mapFailure));
    const preview = planned.entries[0]?.action;
    // Mark before the commit so a later failure never claims nothing changed.
    if (preview === "create" || preview === "update" || preview === "adopt-detected")
      yield* markStartMutation(plan);
    const result = yield* managedFile.value.apply([entry]).pipe(Effect.scoped, mapFailures(mapFailure));
    const applied = result.entries[0];
    if (applied?.action === "create" || applied?.action === "update") yield* markStartMutation(plan);
    if (Option.isNone(events) || applied === undefined) continue;
    const body = ((): string | undefined => {
      switch (applied.action) {
        case "create":
          return applied.seedApplied === true
            ? `Lando created ${applied.path} from ${file.seed ?? "its seed file"} and added its settings block.`
            : `Lando created ${applied.path} with its settings block.`;
        case "update":
          return `Lando updated its settings block in ${applied.path}.`;
        case "skip-unchanged":
        case "skip-adopted":
        case "conflict":
        case "adopt-detected":
          return undefined;
      }
    })();
    if (body === undefined) continue;
    // Events are observational: a failed publish never fails the activation.
    yield* events.value
      .publish(MessageInfoEvent.make({ body, timestamp: DateTime.nowUnsafe() }))
      .pipe(Effect.catchCause(() => Effect.void));
  }
  // A file the previously applied plan declared and this plan does not keeps its
  // old block otherwise, and those values would keep overriding earlier lines.
  for (const file of retired) {
    const service = file.services[0] ?? "this app";
    const entry = dotenvEntry(file, appRoot, true);
    const mapFailure = (error: ManagedFileError): ManagedFileError =>
      dotenvError(error, file.file, service, undefined);
    const planned = yield* managedFile.value.plan([entry]).pipe(mapFailures(mapFailure));
    if (planned.entries[0]?.action === "update") yield* markStartMutation(plan);
    const result = yield* managedFile.value.apply([entry]).pipe(Effect.scoped, mapFailures(mapFailure));
    if (result.entries[0]?.action !== "update") continue;
    yield* markStartMutation(plan);
    if (Option.isNone(events)) continue;
    yield* events.value
      .publish(
        MessageInfoEvent.make({
          body: `Lando removed its settings block from ${file.file}.`,
          timestamp: DateTime.nowUnsafe(),
        }),
      )
      .pipe(Effect.catchCause(() => Effect.void));
  }
});
