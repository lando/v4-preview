import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { CommandInputValidationError, DataTransferError, errnoCode } from "@lando/sdk/errors";
import { Effect } from "effect";

const isMissing = (cause: unknown) => {
  const code = errnoCode(cause);
  return code === "ENOENT" || code === "ENOTDIR";
};

/** Where a link leads; for one that leads nowhere, the path it names. */
const linkTarget = (path: string) =>
  realpath(path).catch(async () => resolve(await realpath(dirname(path)), await readlink(path)));

/**
 * Refuse non-files before atomic replacement can destroy them or bypass a pipe, and links, because
 * writing through one could overwrite a file nobody named. Resolves whether an existing file would be
 * overwritten.
 */
export const ensureExportDestination = (
  path: string,
): Effect.Effect<boolean, CommandInputValidationError | DataTransferError> =>
  Effect.tryPromise({
    try: async () => {
      const entry = await lstat(path).catch((cause: unknown) => {
        if (isMissing(cause)) return undefined;
        throw cause;
      });
      if (entry?.isSymbolicLink() !== true) return { entry };
      // A link to a folder or a pipe gets the advice for what it leads to.
      const found = await stat(path).catch(() => undefined);
      return found === undefined || found.isFile()
        ? { entry, leadsTo: await linkTarget(path) }
        : { entry: found };
    },
    catch: (cause) =>
      new DataTransferError({
        message: `Failed to inspect the export destination: ${path}`,
        toEndpoint: "hostPath",
        operation: "inspect",
        remediation: "Check that the destination's directory exists and is readable, then retry the export.",
        cause,
      }),
  }).pipe(
    Effect.flatMap(({ entry, leadsTo }) => {
      if (entry === undefined) return Effect.succeed(false);
      if (entry.isFile()) return Effect.succeed(true);
      let message: string;
      let remediation: string;
      if (leadsTo !== undefined) {
        message = `Export destination is a link to ${leadsTo}: ${path}`;
        remediation = `Export to ${leadsTo} directly, or remove the link.`;
      } else if (entry.isDirectory()) {
        message = `Export destination is a directory: ${path}`;
        remediation = "Pass a file path, for example a dump.sql.gz inside that directory.";
      } else {
        message = `Export destination is not a regular file: ${path}`;
        remediation = `To stream into a pipe or another program, pass - and redirect stdout: lando db:export - > ${path}`;
      }
      return Effect.fail(
        new CommandInputValidationError({
          message,
          remediation,
          target: "db:export",
          field: "file",
          kind: "arg",
          reason: "constraint",
        }),
      );
    }),
  );
