import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  compiledBinarySourceDigest,
  readCompiledBinarySourceReceipt,
} from "./compiled-binary-source-receipt.ts";

type MissingBinaryReason = "missing" | "directory" | "not-executable";
type BinaryReason = MissingBinaryReason | "unrecorded" | "stale" | "unverified";

const PROBLEMS = {
  missing: "does not exist",
  directory: "is a directory",
  "not-executable": "is not executable",
  unrecorded: "has no build stamp",
  stale: "was built from different sources",
  unverified: "could not be checked against the current sources",
} as const satisfies Record<BinaryReason, string>;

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

export class MissingLiveTestBinaryError extends LiveTestBinaryError {
  override readonly name = "MissingLiveTestBinaryError";
}

export const requireExecutableLiveTestBinary = async (cwd: string, override?: string): Promise<string> => {
  const path = resolve(
    cwd,
    override ?? (process.platform === "win32" ? "core/dist/lando.exe" : "core/dist/lando"),
  );
  let reason: MissingBinaryReason | undefined;
  try {
    if ((await stat(path)).isDirectory()) reason = "directory";
    else await access(path, constants.X_OK);
  } catch (cause) {
    reason =
      cause instanceof Error && "code" in cause && cause.code === "ENOENT" ? "missing" : "not-executable";
  }
  if (reason !== undefined) throw new MissingLiveTestBinaryError(path, reason, override !== undefined);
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
    if (recorded !== (await compiledBinarySourceDigest(cwd))) {
      throw new LiveTestBinaryError(path, "stale", overrideSet);
    }
  } catch (cause) {
    if (cause instanceof LiveTestBinaryError) throw cause;
    throw new LiveTestBinaryError(path, "unverified", overrideSet, { cause });
  }
  return path;
};
