import type { LandofileIncludeError } from "@lando/sdk/errors";
import {
  type ValueOrigins,
  type ValueWithOrigins,
  isMergeDirective,
  isPlainRecord,
  mergeValuesWithOrigins,
  valueOriginAt,
} from "@lando/sdk/landofile";
import { IncludeEntry, type LandofileShape, type ToolingVarLiteral } from "@lando/sdk/schema";
import { includeError } from "./include-guard.ts";
import { includeAcquisitionView } from "./include-layer-overlays.ts";
import type { AuthoredOrigin, AuthoredOverlay } from "./provenance.ts";
import {
  isRemoteSource,
  normalizedToolingSource,
  toolingIncludeIdentity,
} from "./tooling-include-source-roots.ts";

type ObjectIncludeEntry = Exclude<IncludeEntry, string>;

export interface NormalizedToolingInclude {
  readonly varOrigins?: ValueOrigins<AuthoredOrigin> | undefined;
  readonly origin?: AuthoredOrigin | undefined;
  readonly source: string;
  readonly namespace: string | undefined;
  readonly flatten: boolean;
  readonly internal: boolean;
  readonly optional: boolean;
  readonly aliases: ReadonlyArray<string>;
  readonly excludes: ReadonlyArray<string>;
  readonly vars: Readonly<Record<string, ToolingVarLiteral>>;
}

type ToolingIncludeSurface = Pick<LandofileShape, "includes">;

const TOOLING_ONLY_FIELDS = [
  "namespace",
  "flatten",
  "internal",
  "optional",
  "aliases",
  "excludes",
  "vars",
] as const;

const TOOLING_TRANSPORT_FIELDS = ["path", "version"] as const;

const NAMESPACE_REMEDIATION =
  "Set namespace: on the tooling include, or set flatten: true to register its tasks unprefixed.";

const FLATTEN_ALIASES_REMEDIATION =
  "Drop flatten: true to register the aliases as extra namespaces, or remove aliases: from the flattened include.";

const KIND_REMEDIATION =
  'Move the field to a kind: "tooling" include, or drop it from this Landofile fragment include.';
const LOCAL_SOURCE_REMEDIATION =
  "Use a local tooling-fragment path and remove transport-only path or version fields.";

export { resolveToolingIncludeSourceRoots } from "./tooling-include-source-roots.ts";

interface ComposedToolingInclude {
  readonly value: ObjectIncludeEntry;
  readonly origins: ValueOrigins<AuthoredOrigin>;
}

const groupByNamespace = (
  source: ValueWithOrigins<AuthoredOrigin>,
  appRoot: string,
): ReadonlyMap<string, ReadonlyArray<ComposedToolingInclude>> => {
  const declared = new Map<string, ComposedToolingInclude[]>();
  const origins = source.origins;
  if (!isPlainRecord(source.value)) return declared;
  for (const [index, entry] of (includeAcquisitionView(source.value).includes ?? []).entries()) {
    if (typeof entry === "string" || entry.kind !== "tooling") continue;
    const child = origins.children.get("includes")?.children.get(index);
    const composed = { value: entry, origins: child ?? origins };
    const key = entry.namespace ?? normalizedToolingSource(entry.source, appRoot);
    const group = declared.get(key);
    if (group === undefined) declared.set(key, [composed]);
    else group.push(composed);
  }
  return declared;
};

/**
 * Compose tooling includes across sources by namespace, or by source without one: a higher source
 * adds a new include and overrides one it names again. Turning one off takes the same namespace and
 * the same source, so a skipped entry never removes a different fragment. Ordinary `includes` entries
 * have no such key; each file resolves its own.
 *
 * Declarations made *within* one source are siblings, not overrides, because several fragments may
 * share a namespace. Only a single declaration overriding a single earlier one deep-merges, so an
 * include's options survive a higher layer that only redirects its source.
 */
export const composeToolingIncludeEntries = (
  sources: ReadonlyArray<AuthoredOverlay>,
  appRoot: string,
): ReadonlyArray<ComposedToolingInclude> => {
  const composed = new Map<string, ReadonlyArray<ComposedToolingInclude>>();
  for (const source of sources) {
    if (isPlainRecord(source.value) && isMergeDirective(source.value.includes)) composed.clear();
    const disabled = source.disabledTooling;
    if (disabled !== undefined)
      for (const [key, inherited] of composed) {
        const kept = inherited.filter(({ value }) => !disabled.has(toolingIncludeIdentity(value, appRoot)));
        if (kept.length === 0) composed.delete(key);
        else composed.set(key, kept);
      }
    for (const [key, declared] of groupByNamespace(source, appRoot)) {
      const existing = composed.get(key);
      const overridden = existing?.length === 1 && declared.length === 1 ? existing[0] : undefined;
      const override = declared[0];
      if (overridden === undefined || override === undefined) {
        composed.set(key, declared);
        continue;
      }
      const merged = mergeValuesWithOrigins(
        IncludeEntry,
        { value: overridden.value, origins: overridden.origins },
        { value: override.value, origins: override.origins },
      );
      composed.set(key, [{ value: merged.value as ObjectIncludeEntry, origins: merged.origins }]);
    }
  }
  return [...composed.values()].flat();
};

export const hasToolingIncludes = (landofile: ToolingIncludeSurface): boolean =>
  (landofile.includes ?? []).some((entry) => typeof entry !== "string" && entry.kind === "tooling");

export const assertCompatibleIncludeFields = (
  landofile: ToolingIncludeSurface,
): LandofileIncludeError | undefined => {
  for (const [index, entry] of (landofile.includes ?? []).entries()) {
    if (typeof entry === "string") continue;
    if (entry.kind === "tooling") {
      const offending = TOOLING_TRANSPORT_FIELDS.find((field) => entry[field] !== undefined);
      if (offending !== undefined) {
        return includeError({
          message: `Tooling include ${entry.source} sets unsupported transport field "${offending}".`,
          source: entry.source,
          kind: "forbidden-field",
          path: ["includes", index],
          remediation: LOCAL_SOURCE_REMEDIATION,
        });
      }
      if (isRemoteSource(entry.source)) {
        return includeError({
          message: `Tooling include ${entry.source} uses an unsupported remote source.`,
          source: entry.source,
          kind: "forbidden-field",
          path: ["includes", index],
          remediation: LOCAL_SOURCE_REMEDIATION,
        });
      }
      continue;
    }
    const offending = TOOLING_ONLY_FIELDS.find((field) => entry[field] !== undefined);
    if (offending === undefined) continue;
    return includeError({
      message: `Include ${entry.source} sets tooling-only field "${offending}" on a kind: "${entry.kind ?? "landofile"}" include.`,
      source: entry.source,
      kind: "forbidden-field",
      path: ["includes", index],
      remediation: KIND_REMEDIATION,
    });
  }
  return undefined;
};

export const normalizeToolingIncludes = (
  landofile: ToolingIncludeSurface,
  origins: ValueOrigins<AuthoredOrigin>,
): ReadonlyArray<NormalizedToolingInclude> =>
  (landofile.includes ?? []).flatMap((entry, index) =>
    typeof entry === "string" || entry.kind !== "tooling"
      ? []
      : [
          {
            varOrigins: origins.children.get("includes")?.children.get(index)?.children.get("vars"),
            origin: valueOriginAt(origins, ["includes", index]).source,
            source: entry.source,
            namespace: entry.namespace,
            flatten: entry.flatten === true,
            internal: entry.internal === true,
            optional: entry.optional === true,
            aliases: entry.aliases ?? [],
            excludes: entry.excludes ?? [],
            vars: entry.vars ?? {},
          },
        ],
  );

/**
 * `aliases:` alias the include-namespace, which `flatten: true` removes, so the
 * pair would be accepted and then ignored: flattening removes the
 * include-namespace the aliases would alias. An include-level `dir:` is
 * rejected for the same reason (task-level `dir:` is itself unsupported, so an
 * include-level working directory would be accepted and then silently have no
 * effect); this guard applies the same fail-closed rule to aliases.
 */
export const assertNamespacing = (entry: NormalizedToolingInclude): LandofileIncludeError | undefined => {
  if (entry.flatten) {
    return entry.aliases.length === 0
      ? undefined
      : includeError({
          message: `Tooling include ${entry.source} sets aliases: with flatten: true, which removes the namespace they would alias.`,
          source: entry.source,
          kind: "forbidden-field",
          remediation: FLATTEN_ALIASES_REMEDIATION,
        });
  }
  return entry.namespace !== undefined && entry.namespace.trim() !== ""
    ? undefined
    : includeError({
        message: `Tooling include ${entry.source} must declare a namespace.`,
        source: entry.source,
        kind: "forbidden-field",
        remediation: NAMESPACE_REMEDIATION,
      });
};
