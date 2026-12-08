import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { SchemaCompatibilityInputError, parseJson } from "../schema-compatibility-artifacts.ts";
import { FINGERPRINT_PATTERN } from "./fingerprint.ts";
import type { CompatibilityChange, CompatibilityLocation, JsonValue, PersistedStateRef } from "./model.ts";
import { isJsonObject, isPersistedStoreId } from "./model.ts";

export const EXCEPTIONS_DIRECTORY = "sdk/compatibility-exceptions";

/** One exception file. An empty justification marks a tool-owned draft that accepts nothing. */
export interface ExceptionFile {
  /** Repo-relative path; the name carries no meaning. */
  readonly path: string;
  readonly justification: string;
  readonly changes: ReadonlyArray<CompatibilityChange>;
}

export const isDraft = (file: Pick<ExceptionFile, "justification">): boolean =>
  file.justification.trim().length === 0;

const EXCEPTION_FILE_NAME = /^[a-z0-9][a-z0-9._-]*\.json$/;

/** Whether an entry claims to be an exception file, which `requireExceptionFileName` then checks. */
export const isExceptionFileName = (name: string): boolean => name.toLowerCase().endsWith(".json");

export const requireExceptionFileName = (name: string, source: string): void => {
  if (!EXCEPTION_FILE_NAME.test(name)) {
    throw new SchemaCompatibilityInputError(
      `${JSON.stringify(source)} is not a valid exception file name; use lowercase letters, digits, ".", "_", and "-", starting with a letter or digit and ending in ".json".`,
    );
  }
};

const FILE_KEYS = new Set(["justification", "changes"]);
const CHANGE_KEYS = new Set(["fingerprint", "changeKind", "locations", "persistedState"]);

const parsePersistedState = (value: JsonValue, source: string): PersistedStateRef => {
  if (
    !isJsonObject(value) ||
    !isPersistedStoreId(value.store) ||
    typeof value.version !== "number" ||
    !Number.isInteger(value.version) ||
    value.version < 1
  ) {
    throw new SchemaCompatibilityInputError(
      `${source} has invalid persistedState; expected { store: registered persisted store id, version: positive integer }.`,
    );
  }
  return { store: value.store, version: value.version };
};

const parseLocations = (
  value: JsonValue | undefined,
  source: string,
): ReadonlyArray<CompatibilityLocation> => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new SchemaCompatibilityInputError(`${source} has a change without locations.`);
  }
  const seen = new Set<string>();
  return value.map((location) => {
    if (
      !isJsonObject(location) ||
      Object.keys(location).length !== 2 ||
      typeof location.surface !== "string" ||
      typeof location.path !== "string"
    ) {
      throw new SchemaCompatibilityInputError(
        `${source} has an invalid location; expected { surface, path }.`,
      );
    }
    const key = `${location.surface}\0${location.path}`;
    if (seen.has(key)) {
      throw new SchemaCompatibilityInputError(
        `${source} repeats location ${location.surface} ${location.path} in one change.`,
      );
    }
    seen.add(key);
    return { surface: location.surface, path: location.path };
  });
};

const parseChange = (value: JsonValue, source: string): CompatibilityChange => {
  if (
    !isJsonObject(value) ||
    Object.keys(value).some((key) => !CHANGE_KEYS.has(key)) ||
    typeof value.fingerprint !== "string" ||
    !FINGERPRINT_PATTERN.test(value.fingerprint) ||
    typeof value.changeKind !== "string"
  ) {
    throw new SchemaCompatibilityInputError(
      `${source} contains an invalid change; expected { fingerprint, changeKind, locations, persistedState? } as written by bun run fix:compat-exceptions.`,
    );
  }
  const locations = parseLocations(value.locations, source);
  const persistedState =
    value.persistedState === undefined
      ? undefined
      : Array.isArray(value.persistedState)
        ? value.persistedState.map((ref) => parsePersistedState(ref, source))
        : parsePersistedState(value.persistedState, source);
  return {
    fingerprint: value.fingerprint,
    changeKind: value.changeKind,
    locations,
    ...(persistedState === undefined ? {} : { persistedState }),
  };
};

/** `source` names the file in errors when it differs from its repo path, such as a base revision. */
export const parseExceptionFile = (text: string, path: string, source = path): ExceptionFile => {
  const value = parseJson(text, source);
  if (
    !isJsonObject(value) ||
    Object.keys(value).some((key) => !FILE_KEYS.has(key)) ||
    typeof value.justification !== "string" ||
    !Array.isArray(value.changes) ||
    value.changes.length === 0
  ) {
    throw new SchemaCompatibilityInputError(
      `${source} is not a compatibility exception; expected { justification: string, changes: non-empty array }.`,
    );
  }
  return {
    path,
    justification: value.justification,
    changes: value.changes.map((change) => parseChange(change, source)),
  };
};

export const serializeExceptionFile = (file: Omit<ExceptionFile, "path">): string => {
  const changes = file.changes.map((change) => ({
    fingerprint: change.fingerprint,
    changeKind: change.changeKind,
    locations: change.locations.map(({ surface, path }) => ({ surface, path })),
    ...(change.persistedState === undefined ? {} : { persistedState: change.persistedState }),
  }));
  return `${JSON.stringify({ justification: file.justification, changes }, null, 2)}\n`;
};

const isMissingPath = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

const readFailure = (path: string, error: unknown): SchemaCompatibilityInputError =>
  new SchemaCompatibilityInputError(
    `Cannot read ${path}.`,
    error instanceof Error ? error.message : String(error),
  );

export const loadExceptionFiles = async (repoRoot: string): Promise<ReadonlyArray<ExceptionFile>> => {
  let names: ReadonlyArray<string>;
  try {
    const directory = await lstat(join(repoRoot, EXCEPTIONS_DIRECTORY));
    if (!directory.isDirectory()) {
      throw new SchemaCompatibilityInputError(
        `${EXCEPTIONS_DIRECTORY} must be a directory, not a symlink or file.`,
      );
    }
    const entries = await readdir(join(repoRoot, EXCEPTIONS_DIRECTORY), { withFileTypes: true });
    const exceptionEntries = entries.filter((entry) => isExceptionFileName(entry.name));
    for (const entry of exceptionEntries) {
      requireExceptionFileName(entry.name, `${EXCEPTIONS_DIRECTORY}/${entry.name}`);
    }
    const irregular = exceptionEntries.find((entry) => !entry.isFile());
    if (irregular !== undefined) {
      throw new SchemaCompatibilityInputError(
        `${EXCEPTIONS_DIRECTORY}/${irregular.name} must be a regular file, not a symlink or directory.`,
      );
    }
    names = exceptionEntries.map(({ name }) => name);
  } catch (error) {
    if (error instanceof SchemaCompatibilityInputError) throw error;
    if (isMissingPath(error)) return [];
    throw readFailure(EXCEPTIONS_DIRECTORY, error);
  }
  return Promise.all(
    [...names].sort().map(async (name) => {
      const path = `${EXCEPTIONS_DIRECTORY}/${name}`;
      let text: string;
      try {
        text = await Bun.file(join(repoRoot, path)).text();
      } catch (error) {
        throw readFailure(path, error);
      }
      return parseExceptionFile(text, path);
    }),
  );
};

export interface ExceptionFileWrite {
  readonly path: string;
  readonly content: string;
}

export interface ExceptionFileDelete {
  readonly path: string;
  /** Serialized parsed content the plan saw; a file that changed since then is not deleted. */
  readonly expected: string;
}

type CurrentFile =
  | { readonly state: "missing" }
  | { readonly state: "unparseable" }
  | { readonly state: "present"; readonly file: ExceptionFile };

const readCurrent = async (repoRoot: string, path: string): Promise<CurrentFile> => {
  const handle = Bun.file(join(repoRoot, path));
  if (!(await handle.exists())) return { state: "missing" };
  try {
    return { state: "present", file: parseExceptionFile(await handle.text(), path) };
  } catch (error) {
    if (error instanceof SchemaCompatibilityInputError) return { state: "unparseable" };
    throw error;
  }
};

const changedDuringRun = (path: string): SchemaCompatibilityInputError =>
  new SchemaCompatibilityInputError(
    `${path} changed while bun run fix:compat-exceptions was running, so nothing was written. Rerun the command.`,
  );

/**
 * Applies deletions, then writes, after checking every target against the
 * snapshot the plan came from: a write may replace only a draft, and a delete
 * only a file whose parsed content is unchanged.
 */
export const applyExceptionRewrite = async (
  repoRoot: string,
  plan: {
    readonly writes: ReadonlyArray<ExceptionFileWrite>;
    readonly deletes: ReadonlyArray<ExceptionFileDelete>;
  },
): Promise<void> => {
  for (const { path } of plan.writes) {
    const current = await readCurrent(repoRoot, path);
    const replaceable = current.state === "missing" || (current.state === "present" && isDraft(current.file));
    if (!replaceable) throw changedDuringRun(path);
  }
  for (const { path, expected } of plan.deletes) {
    const current = await readCurrent(repoRoot, path);
    const unchanged =
      current.state === "missing" ||
      (current.state === "present" && serializeExceptionFile(current.file) === expected);
    if (!unchanged) throw changedDuringRun(path);
  }
  await Promise.all(plan.deletes.map(({ path }) => rm(join(repoRoot, path), { force: true })));
  await Promise.all(plan.writes.map(({ path, content }) => Bun.write(join(repoRoot, path), content)));
};
