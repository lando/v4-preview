import type { Stats } from "node:fs";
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

const unlessMissing = (cause: unknown) => {
  if (isMissing(cause)) return undefined;
  throw cause;
};

/** The link on the way to a missing `path` that leads nowhere, so no folder can be created there. */
const brokenFolderLink = async (path: string): Promise<string | undefined> => {
  const folder = dirname(path);
  if (folder === path) return undefined;
  const entry = await lstat(folder).catch(unlessMissing);
  if (entry === undefined) return brokenFolderLink(folder);
  const broken = entry.isSymbolicLink() && (await stat(folder).catch(unlessMissing)) === undefined;
  return broken ? folder : undefined;
};

/**
 * Refuse non-files before atomic replacement can destroy them or bypass a pipe, and links, because
 * writing through one could overwrite a file nobody named. A folder link that leads nowhere is refused
 * too. Resolves whether an existing file would be overwritten.
 */
export const ensureExportDestination = (
  path: string,
): Effect.Effect<boolean, CommandInputValidationError | DataTransferError> =>
  Effect.tryPromise({
    try: async (): Promise<{
      readonly entry?: Stats;
      readonly leadsTo?: string;
      readonly broken?: { readonly link: string; readonly target: string };
    }> => {
      const entry = await lstat(path).catch(unlessMissing);
      if (entry === undefined) {
        const link = await brokenFolderLink(path);
        return link === undefined ? {} : { broken: { link, target: await linkTarget(link) } };
      }
      if (!entry.isSymbolicLink()) return { entry };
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
    Effect.flatMap(({ entry, leadsTo, broken }) => {
      if (entry === undefined && broken === undefined) return Effect.succeed(false);
      if (entry?.isFile() === true) return Effect.succeed(true);
      let message: string;
      let remediation: string;
      if (broken !== undefined) {
        message = `Export folder ${broken.link} is a link to ${broken.target}, which does not exist.`;
        remediation = `Create ${broken.target}, or change the link, then retry the export.`;
      } else if (leadsTo !== undefined) {
        message = `Export destination is a link to ${leadsTo}: ${path}`;
        remediation = `Export to ${leadsTo} directly, or remove the link.`;
      } else if (entry?.isDirectory() === true) {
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
