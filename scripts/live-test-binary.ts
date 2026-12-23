import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { causeMessage } from "@lando/sdk/errors";
import {
  compiledBinaryDigest,
  compiledBinarySourceDigest,
  readCompiledBinarySourceReceipt,
} from "./compiled-binary-source-receipt.ts";

const PROBLEMS = {
  missing: "does not exist",
  directory: "is a directory",
  "not-executable": "is not executable",
  unrecorded: "has no build stamp",
  stale: "was built from different sources",
  replaced: "does not match its build stamp",
  unverified: "could not be checked against the current sources",
} as const;

type BinaryReason = keyof typeof PROBLEMS;

export class LiveTestBinaryError extends Error {
  constructor(
    readonly path: string,
    readonly reason: BinaryReason,
    overrideSet: boolean,
    cause?: unknown,
  ) {
    const source = overrideSet ? " (LANDO_SCENARIO_E2E_BINARY)" : "";
    const problem = `Live test CLI ${path}${source} ${PROBLEMS[reason]}`;
    super(
      reason === "unverified"
        ? `${problem}: ${causeMessage(cause)}`
        : `${problem}. Run (cd core && bun run build) or set LANDO_SCENARIO_E2E_BINARY.`,
      { cause },
    );
    this.name = "LiveTestBinaryError";
  }
}

const localBuildPath = (cwd: string): string =>
  resolve(cwd, process.platform === "win32" ? "core/dist/lando.exe" : "core/dist/lando");

export const requireExecutableLiveTestBinary = async (cwd: string, override?: string): Promise<string> => {
  const path = override === undefined ? localBuildPath(cwd) : resolve(cwd, override);
  let reason: BinaryReason | undefined;
  try {
    if ((await stat(path)).isDirectory()) reason = "directory";
    else await access(path, constants.X_OK);
  } catch (cause) {
    reason =
      cause instanceof Error && "code" in cause && cause.code === "ENOENT" ? "missing" : "not-executable";
  }
  if (reason !== undefined) throw new LiveTestBinaryError(path, reason, override !== undefined);
  return path;
};

const localBuildProblem = async (cwd: string, path: string): Promise<BinaryReason | undefined> => {
  const recorded = await readCompiledBinarySourceReceipt(path);
  if (recorded === undefined) return "unrecorded";
  const [sourceDigest, binaryDigest] = await Promise.all([
    compiledBinarySourceDigest(cwd),
    compiledBinaryDigest(path),
  ]);
  if (recorded.sourceDigest !== sourceDigest) return "stale";
  return recorded.binaryDigest === binaryDigest ? undefined : "replaced";
};

/** Any path other than this worktree's own build is a deliberate choice, such as an older release. */
export const requireCurrentLiveTestBinary = async (cwd: string, override?: string): Promise<string> => {
  const path = await requireExecutableLiveTestBinary(cwd, override);
  if (path !== localBuildPath(cwd)) return path;
  const problem = await localBuildProblem(cwd, path).catch((cause: unknown) => {
    throw new LiveTestBinaryError(path, "unverified", override !== undefined, cause);
  });
  if (problem !== undefined) throw new LiveTestBinaryError(path, problem, override !== undefined);
  return path;
};
