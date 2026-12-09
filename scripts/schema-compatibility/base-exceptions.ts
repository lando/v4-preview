import { SchemaCompatibilityInputError } from "../schema-compatibility-artifacts.ts";
import { requireSuccess } from "./command.ts";
import {
  EXCEPTIONS_DIRECTORY,
  type ExceptionFile,
  isExceptionFileName,
  parseExceptionFile,
  requireExceptionFileName,
} from "./exceptions.ts";

interface BaseExceptionRequest {
  readonly baseRef: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly repoRoot: string;
}

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly path: string;
}

const listTree = async (
  request: BaseExceptionRequest,
  commitSha: string,
  pathspec: string,
): Promise<ReadonlyArray<TreeEntry>> => {
  const listing = await requireSuccess(
    {
      command: ["git", "ls-tree", "-z", "--full-tree", commitSha, "--", pathspec],
      cwd: request.repoRoot,
      env: request.env ?? Bun.env,
    },
    `Could not list ${pathspec} at schema compatibility base ${request.baseRef}.`,
  );
  return listing.stdout
    .split("\0")
    .filter((line) => line.length > 0)
    .map((line) => {
      const tab = line.indexOf("\t");
      const meta = line.slice(0, tab);
      const path = line.slice(tab + 1);
      const [mode = "", type = ""] = meta.split(" ");
      return { mode, type, path };
    });
};

const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

/**
 * Exception files committed at the base; a directory absent there holds none.
 * Like the working-tree loader, the directory must be a real tree and every
 * `*.json` entry a regular blob.
 */
export const loadBaseExceptionFiles = async (
  request: BaseExceptionRequest,
  commitSha: string,
): Promise<ReadonlyArray<ExceptionFile>> => {
  const [directory] = await listTree(request, commitSha, EXCEPTIONS_DIRECTORY);
  if (directory === undefined) return [];
  if (directory.type !== "tree") {
    throw new SchemaCompatibilityInputError(
      `${EXCEPTIONS_DIRECTORY} at schema compatibility base ${request.baseRef} is not a directory.`,
    );
  }
  const entries = (await listTree(request, commitSha, `${EXCEPTIONS_DIRECTORY}/`)).filter((entry) =>
    isExceptionFileName(entry.path),
  );
  for (const entry of entries) {
    requireExceptionFileName(
      entry.path.slice(EXCEPTIONS_DIRECTORY.length + 1),
      `${entry.path} at schema compatibility base ${request.baseRef}`,
    );
  }
  const irregular = entries.find((entry) => entry.type !== "blob" || !REGULAR_FILE_MODES.has(entry.mode));
  if (irregular !== undefined) {
    throw new SchemaCompatibilityInputError(
      `${irregular.path} at schema compatibility base ${request.baseRef} is not a regular file.`,
    );
  }
  return Promise.all(
    entries
      .map((entry) => entry.path)
      .sort()
      .map(async (path) => {
        const shown = await requireSuccess(
          {
            command: ["git", "show", `${commitSha}:${path}`],
            cwd: request.repoRoot,
            env: request.env ?? Bun.env,
          },
          `Could not read ${path} at schema compatibility base ${request.baseRef}.`,
        );
        return parseExceptionFile(shown.stdout, path, `${path} at ${request.baseRef}`);
      }),
  );
};
