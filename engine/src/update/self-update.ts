/** Self-update process contracts and binary staging primitives. */
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { makeLandoPaths } from "@lando/paths";

import { Effect } from "effect";

import { UpdatePermissionError } from "./errors.ts";
import { type UpdateWindowsReplacement, defaultWindowsReplacement } from "./windows.ts";

export interface UpdateExecveInput {
  readonly path: string;
  readonly argv: ReadonlyArray<string>;
  readonly env: Record<string, string>;
}

export type UpdateExecve = (input: UpdateExecveInput) => Effect.Effect<void, unknown, never>;
export type UpdateRename = (from: string, to: string) => Promise<void>;

export interface UpdateSelfUpdateOptions {
  readonly installRecordFile?: string;
  readonly platform?: string;
  readonly arch?: string;
  readonly argv?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly execve: UpdateExecve;
  readonly rename?: UpdateRename;
  readonly replaceWindows?: UpdateWindowsReplacement;
}

export const stringEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );

export const posixPermissionRemediation = (executablePath: string): string =>
  `Lando will not run sudo automatically. Fix write permissions for ${dirname(executablePath)}, reinstall Lando into a user-writable directory, or download the matching Lando binary from GitHub Releases and run: sudo install -m 755 <downloaded-lando-binary> ${executablePath}`;

const permissionErrorCodes = new Set(["EACCES", "EPERM"]);

const errorCodeFrom = (cause: unknown): string | undefined => {
  if (typeof cause !== "object" || cause === null) return undefined;
  const code = (cause as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
};

export const isPermissionCause = (cause: unknown): boolean => {
  const code = errorCodeFrom(cause);
  return code !== undefined && permissionErrorCodes.has(code);
};

export interface ResolvedSelfUpdateOptions {
  readonly installRecordFile: string;
  readonly platform: string;
  readonly arch: string;
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly execve: UpdateExecve;
  readonly rename: UpdateRename;
  readonly replaceWindows: UpdateWindowsReplacement;
}

export const resolveSelfUpdateOptions = (
  input: false | UpdateSelfUpdateOptions | undefined,
): ResolvedSelfUpdateOptions | undefined => {
  if (input === false || input === undefined) return undefined;
  return {
    installRecordFile: input.installRecordFile ?? makeLandoPaths({}).installRecordFile,
    platform: input.platform ?? process.platform,
    arch: input.arch ?? process.arch,
    // Engine owns no process-entry facts (engine-closure): the CLI shell supplies
    // the invocation argv; absent that, re-exec falls back to the bare executable.
    argv: input.argv ?? [],
    env: input.env ?? process.env,
    execve: input.execve,
    rename: input.rename ?? rename,
    replaceWindows: input.replaceWindows ?? defaultWindowsReplacement,
  };
};

export const writeDownloadedBinary = (
  path: string,
  bytes: Uint8Array,
  permissionPath = path,
  remediation = posixPermissionRemediation(permissionPath),
): Effect.Effect<void, UpdatePermissionError> =>
  Effect.tryPromise({
    try: async () => {
      await writeFile(path, bytes, { mode: 0o755 });
      await chmod(path, 0o755);
    },
    catch: (cause) =>
      new UpdatePermissionError({
        message: `Failed to write executable update artifact at ${path}.`,
        path: permissionPath,
        remediation,
        cause,
      }),
  });

export const cleanupUpdateTempDir = (tempDir: string): Effect.Effect<void> =>
  Effect.promise(() => rm(tempDir, { recursive: true, force: true })).pipe(Effect.catch(() => Effect.void));

export const reexecUserArgv = (argv: ReadonlyArray<string>): ReadonlyArray<string> => {
  const userArgv = argv.slice(1);
  return userArgv[0]?.startsWith("/$bunfs/") === true ? userArgv.slice(1) : userArgv;
};
