import { ManagedFileError } from "@lando/sdk/errors";
import type { ManagedFile, ManagedFileAction, PortablePath } from "@lando/sdk/schema";
import type { ManagedFileService } from "@lando/sdk/services";
import { Context, Effect } from "effect";
import { type ManagedFileOperation, encode as encodeFormat } from "./codecs.ts";

export class ManagedFileServiceFactory extends Context.Service<
  ManagedFileServiceFactory,
  {
    readonly forBase: (
      base: string,
    ) => Effect.Effect<Context.Service.Shape<typeof ManagedFileService>, ManagedFileError>;
  }
>()("@lando/managed-file/ManagedFileServiceFactory") {}

export type CommitGuard = {
  readonly base: string;
  readonly relPath: string;
} & (
  | { readonly observed: string | null; readonly createOnly?: never }
  | { readonly observed: null; readonly createOnly: true }
);

export interface ManagedFileBackend {
  readonly resolveBase: (
    base: string | undefined,
    operation: ManagedFileOperation,
  ) => Effect.Effect<string, ManagedFileError>;
  readonly resolveTarget: (
    base: string,
    relPath: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<string, ManagedFileError>;
  readonly readMaybe: (
    abs: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<string | null, ManagedFileError>;
  readonly readRawMaybe: (
    abs: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<string | null, ManagedFileError>;
  readonly modeOf: (
    abs: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<number | undefined, ManagedFileError>;
  readonly writeAtomic: (input: {
    readonly abs: string;
    readonly content: string;
    readonly operation: ManagedFileOperation;
    readonly mode?: number;
    readonly guard?: CommitGuard;
  }) => Effect.Effect<"committed" | "stale", ManagedFileError>;
  readonly writeBackup: (input: {
    readonly base: string;
    readonly relPath: string;
    readonly content: string;
    readonly operation: ManagedFileOperation;
  }) => Effect.Effect<PortablePath, ManagedFileError>;
  readonly removeFile: (input: {
    readonly abs: string;
    readonly operation: ManagedFileOperation;
    readonly guard?: { readonly base: string; readonly relPath: string; readonly observed: string };
  }) => Effect.Effect<"removed" | "stale", ManagedFileError>;
}

export interface Decision {
  readonly action: ManagedFileAction;
  readonly relPath: PortablePath;
  readonly abs: string;
  readonly base: string;
  readonly write?: string;
  readonly backupContent?: string;
  readonly conflict?: boolean;
  readonly failConflict?: boolean;
  readonly failRemediation?: string;
  readonly seedApplied?: boolean;
  readonly ensure?: { readonly observed: string | null };
  readonly createOnly?: boolean;
}

export interface DecideContext {
  readonly backend: ManagedFileBackend;
  readonly mf: ManagedFile;
  readonly abs: string;
  readonly base: string;
  readonly marker: string;
  readonly disk: string | null;
  readonly operation: ManagedFileOperation;
  readonly force: boolean;
}

export const remediationForReason = (reason: ManagedFileError["reason"]): string => {
  switch (reason) {
    case "conflict":
      return "Resolve the manual edits to the managed file, delete its marker to adopt it, or re-run with overwrite enabled.";
    case "path":
      return "Managed-file paths must stay inside the resolved base (app root) without escaping via symlinks.";
    case "decode":
      return "Fix the existing file content so it decodes cleanly, then retry.";
    case "format":
      return "Check the managed-file format, content, and permissions, then retry.";
    case "io":
      return "Check filesystem permissions and available disk space, then retry.";
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
};

export const failManaged = (
  reason: ManagedFileError["reason"],
  operation: ManagedFileOperation,
  detail: { readonly path?: string; readonly remediation?: string; readonly cause?: unknown } = {},
): Effect.Effect<never, ManagedFileError> =>
  Effect.fail(
    new ManagedFileError({
      reason,
      operation,
      ...(detail.path === undefined ? {} : { path: detail.path }),
      ...(detail.cause === undefined ? {} : { cause: detail.cause }),
      remediation: detail.remediation ?? remediationForReason(reason),
    }),
  );

export const parsePerms = (
  perms: string | undefined,
  path: string,
  operation: ManagedFileOperation,
): Effect.Effect<number | undefined, ManagedFileError> => {
  if (perms === undefined) return Effect.succeed(undefined);
  if (!/^0?[0-7]{3,4}$/u.test(perms)) {
    return failManaged("format", operation, {
      path,
      remediation: `Invalid managed-file permissions "${perms}"; use an octal string such as "0644" or "0600".`,
    });
  }
  return Effect.succeed(Number.parseInt(perms, 8) & 0o777);
};

export const renderBody = (
  mf: ManagedFile,
  operation: ManagedFileOperation,
): Effect.Effect<string, ManagedFileError> => {
  switch (mf.content.kind) {
    case "text":
      return encodeFormat(mf.format, mf.content.value, { operation });
    case "structured":
      return encodeFormat(mf.format, mf.content.data, { operation });
    default: {
      const unreachable: never = mf.content;
      return unreachable;
    }
  }
};
