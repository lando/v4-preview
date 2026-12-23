import { deserialize, serialize } from "node:v8";
import {
  type LandofileProvenance,
  type LandofileReferencedFile,
  versionConstraintsFor,
} from "@lando/landofile/provenance";
import type { VersionConstraintEntry } from "@lando/landofile/version-constraint";
import type { ToolingDiagnostic } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import type {
  CommandAliasesShape,
  LandofileShape,
  ToolingInputDeclaration,
  ToolingRunSummary,
  ValidationIssue,
} from "@lando/sdk/schema";
import { canonicalCacheJson } from "./canonical.ts";
import { isAppCommandIndexPayload } from "./command-index-validation.ts";
import type { CommandScriptFingerprint } from "./command-script-freshness.ts";

import type { ProjectFileFingerprint } from "./project-file-fingerprint.ts";

export const COMMAND_INDEX_SCHEMA_VERSION = 22n;

export const APP_COMMAND_MAGIC = new Uint8Array([0x4c, 0x43, 0x41, 0x43]);

export const COMMAND_INDEX_HEADER_BYTES = 12;
const VERSION_OFFSET = 4;

interface CommandIdentity {
  readonly id: string;
  readonly summary: string;
  readonly sourceKind: "tooling" | "bun-script";
  readonly visibility: "public" | "internal";
}

export interface ReadyCommandIndexEntry extends CommandIdentity {
  readonly _tag: "Ready";
  readonly diagnostic?: never;
  readonly service?: string;
  readonly input: ToolingInputDeclaration;
  readonly wrapper?: true;
  readonly runs?: ToolingRunSummary;
  /** A script whose front-matter `env` reads a public route fact, so its run needs the app tier. */
  readonly readsRouteFacts?: true;
  /** The command asks before every run. Execution rereads this from the authoritative declaration. */
  readonly destructive?: true;
}

export interface DisabledCommandIndexEntry extends CommandIdentity {
  readonly _tag: "Disabled";
  readonly input?: never;
  readonly service?: never;
  readonly wrapper?: never;
  readonly runs?: never;
  readonly readsRouteFacts?: never;
  readonly destructive?: never;
  readonly diagnostic?: never;
  readonly source: { readonly path: string; readonly task: string };
}

export type CommandLoadError =
  | ToolingDiagnostic
  | {
      readonly _tag: string;
      readonly message: string;
      readonly remediation?: string;
      /** Located script findings, when the content failure has them. */
      readonly issues?: readonly ValidationIssue[];
      readonly omittedIssueCount?: number;
      readonly source?: { readonly path: string; readonly task: string };
    };

export interface UnavailableCommandIndexEntry extends CommandIdentity {
  readonly _tag: "Unavailable";
  readonly input?: never;
  readonly service?: never;
  readonly wrapper?: never;
  readonly runs?: never;
  readonly readsRouteFacts?: never;
  readonly destructive?: never;
  readonly diagnostic: CommandLoadError;
}

export type CommandIndexEntry =
  | ReadyCommandIndexEntry
  | DisabledCommandIndexEntry
  | UnavailableCommandIndexEntry;

export interface AppCommandIndexPayload {
  readonly schemaVersion: number;
  readonly landoVersion: string;
  readonly appName: string;
  readonly sourceFile: string;
  readonly sourceEnvironment: CommandEnvironment;
  readonly sourceContentHash?: string;
  readonly sourceLocalIncludePaths?: ReadonlyArray<string>;
  readonly sourceReferencedFiles?: ReadonlyArray<LandofileReferencedFile>;
  readonly sourceProjectFiles: readonly ProjectFileFingerprint[];
  readonly sourceScripts?: readonly CommandScriptFingerprint[];
  readonly sourceMtimeMs: number;
  readonly sourceSize: number;
  readonly versionConstraints?: ReadonlyArray<VersionConstraintEntry>;
  readonly toolingFingerprint?: string;
  readonly entriesFingerprint?: string;
  /**
   * The app's own `commandAliases` as composed, with absent fields kept absent: readers merge it over
   * the global policy at use time, where an absent field inherits and a present one overrides.
   */
  readonly aliasPolicy?: CommandAliasesShape;
  readonly generatedAtMs: number;
  readonly entries: ReadonlyArray<CommandIndexEntry>;
}

const stableFingerprint = (value: unknown): string => sha256Hex(canonicalCacheJson(value));

export type CommandEnvironment =
  | { readonly _tag: "Names"; readonly names: readonly string[]; readonly hash: string }
  | { readonly _tag: "Complete"; readonly hash: string };

export const commandEnvironmentHash = (
  dependencies:
    | Omit<Extract<CommandEnvironment, { readonly _tag: "Names" }>, "hash">
    | { readonly _tag: "Complete" },
  env: Readonly<Record<string, string | undefined>>,
): string => {
  switch (dependencies._tag) {
    case "Names":
      return stableFingerprint(
        dependencies.names.map((name) => [name, Object.hasOwn(env, name), env[name] ?? null]),
      );
    case "Complete":
      return deriveAppCommandEnvironmentHash(env);
    default:
      return dependencies satisfies never;
  }
};

// Hash the incoming snapshot, before config loading augments it. Entries preserve
// present undefined values separately from absent keys and empty strings.
export const deriveAppCommandEnvironmentHash = (env: Readonly<Record<string, string | undefined>>): string =>
  stableFingerprint(
    Object.keys(env)
      .sort()
      .map((key) => [key, env[key] ?? null]),
  );

export const deriveAppCommandToolingFingerprint = (
  landofile: LandofileShape,
  provenance: LandofileProvenance | undefined,
): string =>
  stableFingerprint({
    services: landofile.services ?? null,
    tooling: landofile.tooling ?? null,
    toolingDefaults: landofile.toolingDefaults ?? null,
    commandAliases: landofile.commandAliases ?? null,
    includes: landofile.includes ?? null,
    versionConstraints: versionConstraintsFor(provenance, landofile, ".lando.yml"),
  });

export const deriveAppCommandEntriesFingerprint = (entries: ReadonlyArray<CommandIndexEntry>): string =>
  stableFingerprint(entries);

const encodePayload = (magic: Uint8Array, payload: unknown): Uint8Array => {
  const header = new Uint8Array(COMMAND_INDEX_HEADER_BYTES);
  header.set(magic, 0);
  new DataView(header.buffer).setBigUint64(VERSION_OFFSET, COMMAND_INDEX_SCHEMA_VERSION, true);
  const body = new Uint8Array(serialize(payload));
  const bytes = new Uint8Array(header.byteLength + body.byteLength);
  bytes.set(header, 0);
  bytes.set(body, header.byteLength);
  return bytes;
};

const magicMatches = (bytes: Uint8Array, magic: Uint8Array): boolean =>
  bytes.byteLength > COMMAND_INDEX_HEADER_BYTES && magic.every((byte, index) => bytes[index] === byte);

const headerMatches = (bytes: Uint8Array, magic: Uint8Array): boolean => {
  if (!magicMatches(bytes, magic)) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getBigUint64(VERSION_OFFSET, true) === COMMAND_INDEX_SCHEMA_VERSION;
};

const decodePayload = (bytes: Uint8Array, magic: Uint8Array): unknown => {
  if (!headerMatches(bytes, magic)) return null;
  try {
    const payload: unknown = deserialize(bytes.subarray(COMMAND_INDEX_HEADER_BYTES));
    if (
      payload === null ||
      typeof payload !== "object" ||
      !Object.hasOwn(payload, "schemaVersion") ||
      !("schemaVersion" in payload) ||
      payload.schemaVersion !== Number(COMMAND_INDEX_SCHEMA_VERSION)
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
};

export const encodeAppCommandIndex = (payload: AppCommandIndexPayload): Uint8Array =>
  encodePayload(APP_COMMAND_MAGIC, payload);

export const decodeAppCommandIndex = (bytes: Uint8Array): AppCommandIndexPayload | null => {
  const payload = decodePayload(bytes, APP_COMMAND_MAGIC);
  return isAppCommandIndexPayload(payload) ? payload : null;
};

/**
 * Which app a command cache belongs to, whichever Lando version wrote it: once the app folder is
 * deleted, no command rewrites the cache. The caller must check the claimed folder.
 */
export const readAppCommandIndexSource = (
  bytes: Uint8Array,
): Pick<AppCommandIndexPayload, "appName" | "sourceFile"> | null => {
  if (!magicMatches(bytes, APP_COMMAND_MAGIC)) return null;
  try {
    const payload: unknown = deserialize(bytes.subarray(COMMAND_INDEX_HEADER_BYTES));
    if (payload === null || typeof payload !== "object") return null;
    if (!("appName" in payload) || !("sourceFile" in payload)) return null;
    const { appName, sourceFile } = payload;
    return typeof appName === "string" && typeof sourceFile === "string" ? { appName, sourceFile } : null;
  } catch {
    return null;
  }
};
