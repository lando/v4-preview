import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { presentLandofileLayers } from "@lando/landofile/layers";
import type {
  LandofileIncludeSource,
  LandofileProvenance,
  LandofileReferencedFile,
} from "@lando/landofile/provenance";
import {
  type VersionConstraintEntry,
  evaluateVersionConstraints,
  isVersionConstraintEntryArray,
  isVersionConstraintSkipped,
} from "@lando/landofile/version-constraint";
import { sha256Hex } from "@lando/sdk/digest";
import { CacheError, type LandofileFormConflictError, isErrnoCode } from "@lando/sdk/errors";
import {
  CurrentExecutableAppPlan,
  type NamedLandofile,
  type PluginManifest,
  type ProviderCapabilities,
} from "@lando/sdk/schema";

import { CacheService, type FileSystem } from "@lando/sdk/services";
import type { Context } from "effect";
import { Clock, Effect, Schema } from "effect";
import { GitHostCheck, readGitDirectories, sameGitDirectories } from "../planner/git-host-checks.ts";
import { ShadowHostCheck, canShadowHostPath } from "../planner/shadow-host-checks.ts";
import { HostExecutionDefaults } from "../services/host-execution-context.ts";
import { CORE_VERSION } from "../version.ts";
import { canonicalCacheJson, compareFingerprintText } from "./canonical.ts";
import { appPlanCachePath } from "./paths.ts";
import { defaultPlanningRuntimeIdentity } from "./planning-runtime.ts";

/** The schema this cache decodes; the compiled-decoder targets must include its AST. */
export const AppPlanCachePayloadPlan = CurrentExecutableAppPlan;

export const APP_PLAN_CACHE_MAGIC = Buffer.from("LCAP");
export const APP_PLAN_CACHE_HEADER_BYTES = 44;
// Bump for serialized-shape or planner-output semantic changes, independently of the package version.
export const APP_PLAN_CACHE_SCHEMA_VERSION = 106n;

interface AppPlanCachePayload {
  readonly schemaVersion: number;
  readonly landoVersion: string;
  readonly key: string;
  readonly versionConstraints: ReadonlyArray<VersionConstraintEntry>;
  readonly shadowHostChecks: readonly ShadowHostCheck[];
  readonly gitHostChecks: readonly GitHostCheck[];
  readonly generatedAtMs: number;
  readonly plan: unknown;
}

export interface AppPlanCacheKeyInput {
  readonly dataRoot?: string | undefined;
  readonly dataName?: string;
  readonly kind?: "user" | "scratch" | "global";
  readonly hostProvider: string;
  readonly appRoot: string;
  /** Invoking host identity; its ids enter the key only when planning renumbers to them. */
  readonly host?: { readonly uid: string; readonly gid: string } | undefined;
  readonly landofile: NamedLandofile;
  readonly providerCapabilities?: ProviderCapabilities;
  readonly pluginManifests: ReadonlyArray<PluginManifest>;
  readonly pluginImplementations?: readonly {
    readonly name: string;
    readonly source: string;
    readonly realpath: string;
    readonly identity: string;
  }[];
  readonly sourceFingerprint?: AppPlanSourceFingerprint;
  readonly planningRuntime?: string;
  readonly hostHome?: string;
  readonly includedFragmentShas?: ReadonlyArray<string>;
  readonly config?: unknown;
  readonly serviceInputs?: unknown;
  readonly appFeatureEnv?: Readonly<Record<string, string | null>>;
  readonly versionConstraints?: ReadonlyArray<VersionConstraintEntry>;
}

export interface AppPlanSourceFingerprint {
  readonly landofileContentHashes: ReadonlyArray<{ readonly source: string; readonly hash: string }>;
  readonly includeLockfileHash: string | null;
  readonly includedFragmentShas: ReadonlyArray<string>;
  readonly referencedFiles: ReadonlyArray<LandofileReferencedFile>;
  readonly includeSources?: ReadonlyArray<LandofileIncludeSource>;
}

const sha256 = (payload: Uint8Array | string): Buffer => createHash("sha256").update(payload).digest();

const readOptionalHash = (path: string): Promise<string | null> =>
  readFile(path).then(
    (content) => sha256Hex(content),
    (cause) => {
      if (isErrnoCode(cause, "ENOENT")) return null;
      throw cause;
    },
  );

const INCLUDE_LOCK_CHECKSUM_PATTERN = /^\s*checksum:\s*['"]?([A-Fa-f0-9]{64})['"]?\s*$/gmu;

const readIncludeLockChecksums = (path: string): Promise<ReadonlyArray<string>> =>
  readFile(path, "utf8").then(
    (content) =>
      [...content.matchAll(INCLUDE_LOCK_CHECKSUM_PATTERN)]
        .map((match) => match[1])
        .filter((checksum): checksum is string => checksum !== undefined)
        .map((checksum) => checksum.toLowerCase())
        .sort(),
    (cause) => {
      if (isErrnoCode(cause, "ENOENT")) return [];
      throw cause;
    },
  );

export const readAppPlanSourceFingerprint = (
  appRoot: string,
  provenance?: LandofileProvenance | undefined,
): Effect.Effect<AppPlanSourceFingerprint, CacheError | LandofileFormConflictError> =>
  presentLandofileLayers(appRoot).pipe(
    Effect.flatMap((layers) =>
      Effect.tryPromise({
        try: async () => {
          const includeLockfilePath = join(appRoot, ".lando.lock.yml");
          return {
            landofileContentHashes: await Promise.all(
              layers.map(async (layer) => ({
                source: layer.filePath,
                hash: (await readOptionalHash(layer.filePath)) ?? "",
              })),
            ),
            includeLockfileHash: await readOptionalHash(includeLockfilePath),
            includedFragmentShas: await readIncludeLockChecksums(includeLockfilePath),
            referencedFiles: provenance?.referencedFiles ?? [],
            includeSources: provenance?.includeSources ?? [],
          };
        },
        catch: (cause) =>
          new CacheError({
            message: `Failed to read app-plan cache source fingerprint for ${appRoot}.`,
            key: "app-plan",
            path: appRoot,
            cause,
            remediation: "Delete the Lando cache entry `app-plan` and re-run the command.",
          }),
      }),
    ),
  );

/** Config upgrades only recommend edits, so a new one must not replan every app. */
const planContributions = ({ contributes = {} }: PluginManifest) => {
  const { configUpgrades: _configUpgrades, ...planned } = contributes;
  return planned;
};

const normalizeManifest = (manifest: PluginManifest) => ({
  name: manifest.name,
  version: manifest.version,
  api: manifest.api,
  enabled: manifest.enabled ?? true,
  bundled: manifest.bundled ?? false,
  contributes: planContributions(manifest),
});

const compareManifests = (
  a: ReturnType<typeof normalizeManifest>,
  b: ReturnType<typeof normalizeManifest>,
): number =>
  compareFingerprintText(a.name, b.name) || compareFingerprintText(a.version, b.version) || a.api - b.api;

/**
 * The provider capabilities whose answer decides whether a cached plan still applies.
 *
 * Every capability a planner reads lands in one of three places:
 *
 * - Derivation input: the read changes a plan field (a service's environment, aliases, a
 *   project-user mapping, a generated job's Compose knobs, the host-proxy extension). It belongs
 *   here, so a reader whose provider answers differently misses the cache and plans again, instead
 *   of receiving a field its provider cannot realize.
 * - Planning refusal: `serviceLogSources` changes no field, but planning refuses a required log file
 *   for either purpose and nothing re-runs that refusal for a cached plan. It belongs here too.
 * - Admission only: the read refuses a plan the provider cannot create. It stays out of the key,
 *   because plan content does not depend on it, and `assertPlanCreateAdmission` re-runs it for
 *   every plan, cached or fresh.
 *
 * Two reads are keyed elsewhere on purpose: a service type's capability-dependent resolution is
 * already carried by the resolved service in `serviceInputs`, and the file-sync selection facts
 * live in `fileSyncCacheInput` beside the selection they feed.
 */
const providerDerivationFacts = (capabilities: ProviderCapabilities, host: AppPlanCacheKeyInput["host"]) => {
  const { composeKnobs, hostProxy } = capabilities;
  return {
    projectUserMapping: capabilities.projectUserMapping,
    bindOwnership: capabilities.bindOwnership,
    // A clone's stop signal and whether Compose config files are read both key off composeSpec.
    composeSpec: capabilities.composeSpec,
    serviceLogSources: capabilities.serviceLogSources,
    hostReachability: capabilities.hostReachability,
    sharedCrossAppNetwork: capabilities.sharedCrossAppNetwork,
    hostProxy: hostProxy ?? null,
    // Sorted so a declaration's order is not key material; `supported` alone is a derivation input
    // (a generated job's restart knob and a clone's stop signal), while `withheld` is remediation.
    composeKnobs: composeKnobs === undefined ? null : { supported: [...composeKnobs.supported].sort() },
    ...(capabilities.projectUserMapping === "image-renumber" && host !== undefined
      ? { hostUid: host.uid, hostGid: host.gid }
      : {}),
  };
};

export const deriveAppPlanCacheKey = (input: AppPlanCacheKeyInput): string => {
  const pluginImplementations = input.pluginImplementations ?? [];
  // Keep registry list order out of the cache key for equivalent manifests.
  const sortedManifests = input.pluginManifests.map(normalizeManifest).sort(compareManifests);
  return sha256(
    canonicalCacheJson({
      cache: "app-plan",
      schemaVersion: Number(APP_PLAN_CACHE_SCHEMA_VERSION),
      landoVersion: CORE_VERSION,
      planningRuntime: input.planningRuntime ?? defaultPlanningRuntimeIdentity(),
      hostHome: input.hostHome ?? homedir(),
      appRoot: input.appRoot,
      dataRoot: input.dataRoot,
      dataName: input.dataName ?? input.landofile.name,
      kind: input.kind ?? "user",
      hostProvider: input.hostProvider,
      landofile: input.landofile,
      providerDerivationFacts:
        input.providerCapabilities === undefined
          ? null
          : providerDerivationFacts(input.providerCapabilities, input.host),
      sourceFingerprint:
        input.sourceFingerprint === undefined
          ? null
          : {
              landofileContentHashes: input.sourceFingerprint.landofileContentHashes,
              includeLockfileHash: input.sourceFingerprint.includeLockfileHash,
              includedFragmentShas: input.sourceFingerprint.includedFragmentShas,
              referencedFiles: input.sourceFingerprint.referencedFiles
                .map(({ absolutePath, size, sha256 }) => ({ absolutePath, size, sha256 }))
                .sort((left, right) => compareFingerprintText(left.absolutePath, right.absolutePath)),
              includeSources: input.sourceFingerprint.includeSources ?? [],
            },
      includedFragmentShas: [
        ...(input.sourceFingerprint?.includedFragmentShas ?? []),
        ...(input.includedFragmentShas ?? []),
      ].sort(),
      versionConstraints: input.versionConstraints ?? [],
      pluginManifests: sortedManifests,
      ...(pluginImplementations.length === 0
        ? {}
        : {
            pluginImplementations: [...pluginImplementations].sort(
              (a, b) =>
                compareFingerprintText(a.name, b.name) ||
                compareFingerprintText(a.source, b.source) ||
                compareFingerprintText(a.realpath, b.realpath),
            ),
          }),
      config: input.config ?? null,
      serviceInputs: input.serviceInputs ?? input.landofile.services ?? {},
      appFeatureEnv: input.appFeatureEnv ?? {},
    }),
  ).toString("hex");
};

const encode = (payload: AppPlanCachePayload): Uint8Array => {
  const body = serialize(payload);
  const header = Buffer.alloc(APP_PLAN_CACHE_HEADER_BYTES);
  APP_PLAN_CACHE_MAGIC.copy(header, 0);
  header.writeBigUInt64BE(APP_PLAN_CACHE_SCHEMA_VERSION, 4);
  sha256(body).copy(header, 12);
  return Buffer.concat([header, body]);
};

const decode = (bytes: Uint8Array): AppPlanCachePayload | null => {
  try {
    const buffer = Buffer.from(bytes);
    if (buffer.length <= APP_PLAN_CACHE_HEADER_BYTES) return null;
    if (!buffer.subarray(0, 4).equals(APP_PLAN_CACHE_MAGIC)) return null;
    if (buffer.readBigUInt64BE(4) !== APP_PLAN_CACHE_SCHEMA_VERSION) return null;
    const body = buffer.subarray(APP_PLAN_CACHE_HEADER_BYTES);
    if (!sha256(body).equals(buffer.subarray(12, APP_PLAN_CACHE_HEADER_BYTES))) return null;
    const payload = deserialize(body) as AppPlanCachePayload;
    if (payload.schemaVersion !== Number(APP_PLAN_CACHE_SCHEMA_VERSION)) return null;
    return payload;
  } catch {
    return null;
  }
};

const versionConstraintsUsable = (
  entries: ReadonlyArray<VersionConstraintEntry>,
  env: Readonly<Record<string, string | undefined>>,
): boolean => {
  const evaluation = evaluateVersionConstraints(entries, CORE_VERSION);
  if (evaluation.invalid.length > 0) return false;
  return evaluation.unsatisfied.length === 0 || isVersionConstraintSkipped(env);
};

export const readCachedAppPlan = Effect.fnUntraced(function* (input: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fileSystem?: Context.Service.Shape<typeof FileSystem> | undefined;
  readonly cacheRoot: string;
  readonly appName: string;
  readonly appRoot: string;
  readonly key: string;
}): Effect.fn.Return<CurrentExecutableAppPlan | null, CacheError> {
  const path = appPlanCachePath(input.cacheRoot, input.appName, input.appRoot);
  const bytes = yield* Effect.tryPromise({
    try: () => readFile(path),
    catch: (cause) =>
      new CacheError({
        message: `Failed to read app-plan cache at ${path}.`,
        key: "app-plan",
        path,
        cause,
        remediation: "Delete the Lando cache entry `app-plan` and re-run the command.",
      }),
  }).pipe(
    Effect.catchIf(
      (error) => isErrnoCode(error.cause, "ENOENT"),
      () => Effect.succeed(null),
    ),
  );
  if (bytes === null) return null;
  const payload = decode(bytes);
  if (payload === null) return null;
  if (payload.landoVersion !== CORE_VERSION || payload.key !== input.key) return null;
  if (!isVersionConstraintEntryArray(payload.versionConstraints)) return null;
  if (
    !versionConstraintsUsable(
      payload.versionConstraints,
      input.env ?? (yield* HostExecutionDefaults)?.env ?? { ...process.env },
    )
  )
    return null;
  if (!Schema.is(Schema.Array(ShadowHostCheck))(payload.shadowHostChecks)) return null;
  for (const check of payload.shadowHostChecks) {
    if ((yield* canShadowHostPath(check.path, input.fileSystem)) !== check.shadowed) return null;
  }
  if (!Schema.is(Schema.Array(GitHostCheck))(payload.gitHostChecks)) return null;
  for (const check of payload.gitHostChecks) {
    const current = yield* readGitDirectories(check.path, check.target, input.fileSystem);
    if (!sameGitDirectories(current, check.directories)) return null;
  }
  return yield* Effect.try({
    try: () => Schema.decodeUnknownSync(AppPlanCachePayloadPlan)(payload.plan),
    catch: (cause) =>
      new CacheError({
        message: `Cached app plan at ${path} failed schema decode.`,
        key: "app-plan",
        path,
        decodeError: cause,
        remediation: "Delete the Lando cache entry `app-plan` and re-run the command.",
      }),
  }).pipe(Effect.catch(() => Effect.succeed(null)));
});

export const writeCachedAppPlan = Effect.fnUntraced(function* (input: {
  readonly cacheRoot: string;
  readonly appName: string;
  readonly appRoot: string;
  readonly key: string;
  readonly plan: CurrentExecutableAppPlan;
  readonly versionConstraints?: ReadonlyArray<VersionConstraintEntry>;
  readonly now?: () => number;
  readonly shadowHostChecks?: readonly ShadowHostCheck[];
  readonly gitHostChecks?: readonly GitHostCheck[];
}): Effect.fn.Return<string, CacheError, CacheService> {
  const path = appPlanCachePath(input.cacheRoot, input.appName, input.appRoot);
  const cache = yield* CacheService;
  const generatedAtMs = input.now === undefined ? yield* Clock.currentTimeMillis : input.now();
  yield* cache.writeAtomic(
    path,
    encode({
      schemaVersion: Number(APP_PLAN_CACHE_SCHEMA_VERSION),
      landoVersion: CORE_VERSION,
      key: input.key,
      versionConstraints: input.versionConstraints ?? [],
      shadowHostChecks: input.shadowHostChecks ?? [],
      gitHostChecks: input.gitHostChecks ?? [],
      generatedAtMs,
      plan: Schema.encodeSync(CurrentExecutableAppPlan)(input.plan),
    }),
  );
  return path;
});
