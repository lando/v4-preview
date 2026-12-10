import { resolve } from "node:path";
import { buildPersistedSchemaSnapshot } from "./build-persisted-schema-snapshot.ts";
import type { AcceptCompatibilityOptions } from "./schema-compatibility/accept-exceptions.ts";
import {
  type CompatibilityException,
  type CompatibilityFinding,
  acceptCompatibilityExceptions,
  classifySchemaChange,
} from "./schema-compatibility/classifier.ts";
import {
  type UnusedExceptionLocation,
  liveExceptions,
  reviewedExceptions,
  unusedExceptionLocations,
} from "./schema-compatibility/exception-liveness.ts";
import { planExceptionRewrite } from "./schema-compatibility/exception-rewrite.ts";
import type { ExceptionReviewInput } from "./schema-compatibility/exception-status.ts";
import { applyExceptionRewrite, loadExceptionFiles } from "./schema-compatibility/exceptions.ts";
import { changeFingerprint } from "./schema-compatibility/fingerprint.ts";
import type { JsonSchema, SurfaceCompatibilityFinding } from "./schema-compatibility/model.ts";
import { normalizeJsonSchema } from "./schema-compatibility/normalize.ts";
import {
  buildPersistedSurfaceStores,
  legacyAppliedPayload,
  readPersistedStoreVersions,
} from "./schema-compatibility/persisted.ts";
import { printCheck, printReviewInstruction, printRewrite } from "./schema-compatibility/report.ts";
import {
  SCHEMA_ARTIFACT_FAMILIES,
  type SchemaArtifactFamily,
  type SchemaArtifactSet,
  SchemaCompatibilityInputError,
  loadWorkingSchemaArtifacts,
} from "./schema-compatibility-artifacts.ts";
import { loadBaseline } from "./schema-compatibility-baseline.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DEFAULT_BASE_REF = "origin/main";

export interface SchemaCompatibilityResult {
  readonly baseRef: string;
  /** The commit `baseRef` resolved to; every base input was read there. */
  readonly baseCommit: string;
  readonly findings: ReadonlyArray<SurfaceCompatibilityFinding>;
  readonly skips: ReadonlyArray<SchemaCompatibilitySkip>;
  /** Approvals this diff adds that accepted no finding; they warn and never fail. */
  readonly unused: ReadonlyArray<UnusedExceptionLocation>;
  /** The exception directory judged against this comparison; `--write` plans from it. */
  readonly review: ExceptionReviewInput;
  readonly ok: boolean;
}

export interface SchemaCompatibilitySkip {
  readonly family: SchemaArtifactFamily;
  readonly count: number;
  readonly generatorPath: string;
  readonly baseRef: string;
}

export const skippedFamilyNotices = (
  after: SchemaArtifactSet,
  baseRef: string,
  unavailableFamilies: ReadonlyArray<SchemaArtifactFamily>,
): ReadonlyArray<SchemaCompatibilitySkip> =>
  unavailableFamilies.map((family) => ({
    family,
    count: [...after.keys()].filter((surface) => surface.startsWith(SCHEMA_ARTIFACT_FAMILIES[family].prefix))
      .length,
    generatorPath: SCHEMA_ARTIFACT_FAMILIES[family].generatorPath,
    baseRef,
  }));

const comparableArtifacts = (
  after: SchemaArtifactSet,
  unavailableFamilies: ReadonlyArray<SchemaArtifactFamily>,
): SchemaArtifactSet => {
  const unavailablePrefixes = unavailableFamilies.map((family) => SCHEMA_ARTIFACT_FAMILIES[family].prefix);
  return new Map(
    [...after].filter(([surface]) => !unavailablePrefixes.some((prefix) => surface.startsWith(prefix))),
  );
};

const rootSchemasFromArtifacts = (artifacts: SchemaArtifactSet): Map<string, JsonSchema> => {
  const roots = new Map<string, JsonSchema>();
  for (const [surface, artifact] of artifacts) {
    if (!surface.startsWith("schema:")) continue;
    roots.set(surface.slice("schema:".length), artifact.schema);
  }
  return roots;
};

/** Adds the store bindings that internal persisted artifacts declare themselves. */
const withArtifactStores = (
  before: SchemaArtifactSet,
  after: SchemaArtifactSet,
  policy: AcceptCompatibilityOptions,
): Required<AcceptCompatibilityOptions> => {
  const persistedStoresBySurface = new Map(policy.persistedStoresBySurface);
  const storeVersions = { ...policy.storeVersions };
  const baseStoreVersions = { ...policy.baseStoreVersions };
  for (const artifact of before.values()) {
    if (artifact.persistedState === undefined) continue;
    const { store, version } = artifact.persistedState;
    persistedStoresBySurface.set(artifact.surface, new Set([store]));
    baseStoreVersions[store] = version;
  }
  for (const artifact of after.values()) {
    if (artifact.persistedState === undefined) continue;
    const { store, version } = artifact.persistedState;
    persistedStoresBySurface.set(artifact.surface, new Set([store]));
    storeVersions[store] = version;
  }
  return { persistedStoresBySurface, storeVersions, baseStoreVersions };
};

export const compareArtifactSets = (
  before: SchemaArtifactSet,
  after: SchemaArtifactSet,
  policy: AcceptCompatibilityOptions & { readonly exceptions: ReadonlyArray<CompatibilityException> },
): ReadonlyArray<SurfaceCompatibilityFinding> => {
  const options = withArtifactStores(before, after, policy);
  const surfaces = [...new Set([...before.keys(), ...after.keys()])].sort();
  return surfaces.flatMap((surface) => {
    const oldArtifact = before.get(surface);
    const newArtifact = after.get(surface);
    let findings: ReadonlyArray<CompatibilityFinding>;
    if (oldArtifact === undefined && newArtifact !== undefined) {
      findings = [
        {
          verdict: "compatible",
          changeKind: "surface-added",
          path: "$",
          message: "A public schema surface was added.",
          fingerprint: changeFingerprint("surface-added", undefined, normalizeJsonSchema(newArtifact.schema)),
          accepted: false,
        },
      ];
    } else if (oldArtifact !== undefined && newArtifact === undefined) {
      findings = [
        {
          verdict: "breaking",
          changeKind: "surface-removed",
          path: "$",
          message: "A public schema surface was removed.",
          fingerprint: changeFingerprint(
            "surface-removed",
            normalizeJsonSchema(oldArtifact.schema),
            undefined,
          ),
          accepted: false,
        },
      ];
    } else if (oldArtifact !== undefined && newArtifact !== undefined) {
      findings = classifySchemaChange(oldArtifact.schema, newArtifact.schema, {
        polarity: newArtifact.polarity,
        persisted: (options.persistedStoresBySurface.get(surface)?.size ?? 0) > 0,
      });
    } else {
      findings = [];
    }
    return acceptCompatibilityExceptions(surface, findings, policy.exceptions, options).map((entry) => ({
      ...entry,
      surface,
    }));
  });
};

export const checkSchemaCompatibility = async (
  baseRef = process.env.LANDO_SCHEMA_COMPATIBILITY_BASE_REF ?? DEFAULT_BASE_REF,
): Promise<SchemaCompatibilityResult> => {
  await buildPersistedSchemaSnapshot();
  const [after, exceptionFiles] = await Promise.all([
    loadWorkingSchemaArtifacts(REPO_ROOT),
    loadExceptionFiles(REPO_ROOT),
  ]);
  const storeVersions = readPersistedStoreVersions();
  const before = await loadBaseline({ repoRoot: REPO_ROOT, baseRef });
  const exceptions = reviewedExceptions(liveExceptions(exceptionFiles, before.exceptionFiles));
  const skips = skippedFamilyNotices(after, baseRef, before.unavailableFamilies);
  const afterRoots = rootSchemasFromArtifacts(after);
  const beforeRoots = rootSchemasFromArtifacts(before.artifacts);
  const persistedStoresBySurface = buildPersistedSurfaceStores(
    afterRoots,
    new Set([...afterRoots.keys(), ...beforeRoots.keys()]),
    beforeRoots,
  );
  const baseline = new Map(before.artifacts);
  const legacy = baseline.get("schema:AppPlan");
  if (legacy !== undefined && !baseline.has("schema:AppliedAppPlan")) {
    const surface = "schema:AppliedAppPlan";
    baseline.set(surface, { ...legacy, surface, schema: legacyAppliedPayload(legacy.schema) });
  }
  const comparable = comparableArtifacts(after, before.unavailableFamilies);
  const policy = { persistedStoresBySurface, storeVersions, baseStoreVersions: before.storeVersions };
  const findings = compareArtifactSets(baseline, comparable, { ...policy, exceptions });
  return {
    baseRef,
    baseCommit: before.commitSha,
    findings,
    skips,
    unused: unusedExceptionLocations(exceptions, findings),
    review: {
      files: exceptionFiles,
      baseFiles: before.exceptionFiles,
      baseCommit: before.commitSha,
      findings,
      stores: withArtifactStores(baseline, comparable, policy),
    },
    ok: findings.every((entry) => entry.accepted || entry.verdict === "compatible"),
  };
};

const main = async (): Promise<void> => {
  const result = await checkSchemaCompatibility();
  printCheck(result);
  if (process.argv.includes("--write")) {
    const plan = planExceptionRewrite(result.review);
    await applyExceptionRewrite(REPO_ROOT, plan);
    printRewrite(plan, result.ok);
  } else {
    printReviewInstruction(result);
    if (!result.ok) process.exitCode = 1;
  }
};

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    if (error instanceof SchemaCompatibilityInputError) {
      process.stderr.write(
        `[schema-compatibility] ${error.message}${error.detail === undefined ? "" : ` ${error.detail}`}\n`,
      );
      process.exitCode = 1;
    } else {
      throw error;
    }
  }
}
