import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { resolve } from "node:path";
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
    options?: ErrorOptions,
  ) {
    const source = overrideSet ? " (LANDO_SCENARIO_E2E_BINARY)" : "";
    super(
      `Live test CLI ${path}${source} ${PROBLEMS[reason]}. Run (cd core && bun run build) or set LANDO_SCENARIO_E2E_BINARY.`,
      options,
    );
    this.name = "LiveTestBinaryError";
  }
}

export const requireExecutableLiveTestBinary = async (cwd: string, override?: string): Promise<string> => {
  const path = resolve(
    cwd,
    override ?? (process.platform === "win32" ? "core/dist/lando.exe" : "core/dist/lando"),
  );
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

export const requireCurrentLiveTestBinary = async (cwd: string, override?: string): Promise<string> => {
  const path = await requireExecutableLiveTestBinary(cwd, override);
  const overrideSet = override !== undefined;
  try {
    const recorded = await readCompiledBinarySourceReceipt(path);
    if (recorded === undefined) {
      if (overrideSet) return path;
      throw new LiveTestBinaryError(path, "unrecorded", overrideSet);
    }
    const [sourceDigest, binaryDigest] = await Promise.all([
      compiledBinarySourceDigest(cwd),
      compiledBinaryDigest(path),
    ]);
    if (recorded.sourceDigest !== sourceDigest) {
      throw new LiveTestBinaryError(path, "stale", overrideSet);
    }
    if (recorded.binaryDigest !== binaryDigest) {
      throw new LiveTestBinaryError(path, "replaced", overrideSet);
    }
  } catch (cause) {
    if (cause instanceof LiveTestBinaryError) throw cause;
    throw new LiveTestBinaryError(path, "unverified", overrideSet, { cause });
  }
  return path;
};
