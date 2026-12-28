import {
  BuildBlock,
  type ConfigTranslateDiagnostic,
  type ConfigTranslateExpectation,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { readsLegacyTopLevelImage } from "./catalog.ts";
import type { ClaimCursor } from "./claims.ts";
import type { Lando3Path, Lando3TranslatorPorts, LegacyOccurrence } from "./contract.ts";
import type { VersionChange } from "./lower-catalog-version.ts";
import { mapping } from "./recipe-layer-choices.ts";

export type V4Wire = Readonly<Record<string, unknown>>;

export type MountFilterLocation = {
  readonly keyPath: Lando3Path;
  readonly occurrence: LegacyOccurrence | undefined;
};

export interface ServiceLoweringContext {
  readonly serviceFacts: Lando3TranslatorPorts["serviceFacts"];
  readonly serviceName: string;
  readonly inherited?: V4Wire;
  /** The recipe options the inherited service reads. */
  readonly recipeOptions?: V4Wire;
  /** The recipe being converted defines the inherited service, so no file holds it yet. */
  readonly inheritedFromRecipe?: true;
  readonly inheritedNginxFrontend?: string;
  /** The ports this service's routes name. `undefined` is a route that names none. */
  readonly routedPorts?: ReadonlySet<number | undefined>;
  /** Something in the files already converted reaches this service, so they decided its port. */
  readonly isReachedBelow?: boolean;
  /** Another service of the file names this one. */
  readonly isUsedByOthers?: boolean;
  /** Any file in this conversion, even a later one, or a lower converted file replaces the type's image. */
  readonly hasOwnImage?: boolean;
  readonly recordVersionChange?: (change: VersionChange) => void;
  readonly appSlug?: string;
  readonly cursor?: ClaimCursor;
  readonly keyPath: Lando3Path;
  readonly fallbackSourceId: string;
  /** Looks up a path relative to this service, such as ["overrides", "tty"]. */
  readonly occurrenceAt: (relative: Lando3Path) => LegacyOccurrence | undefined;
  readonly topLevel: {
    readonly excludes: ReadonlyArray<string>;
    readonly includes: ReadonlyArray<string>;
    readonly includeLocations?: readonly MountFilterLocation[];
  };
}

export const isInheritedServiceOverlay = (service: V4Wire, ctx: ServiceLoweringContext): boolean =>
  service.type === undefined && ctx.inherited !== undefined;

const decodeBuild = Schema.decodeUnknownResult(BuildBlock);

/** Whether a service's own settings name what it runs, rather than only changing another definition. */
export const definesService = (value: unknown): boolean => {
  const service = mapping(value);
  if (service.type !== undefined || service.image !== undefined || service.from !== undefined) return true;
  if (service.build === undefined) return false;
  const build = decodeBuild(service.build);
  return Result.isSuccess(build) && build.success.context !== undefined;
};

export const isAppMountDisabled = (service: V4Wire): boolean =>
  service.app_mount === false || service.app_mount === "disabled" || service.app_mount === "off";

export interface LoweringPatch {
  readonly claims?: readonly Lando3Path[];
  readonly patch: V4Wire;
  readonly companions?: Readonly<Record<string, V4Wire>>;
  readonly topLevel?: V4Wire;
  readonly diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>;
  readonly expectations?: ReadonlyArray<ConfigTranslateExpectation>;
  readonly blocked?: true;
}

export const emptyPatch: LoweringPatch = { patch: {}, diagnostics: [] };

export const hasPlainObjectPrototype = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** Whether the service runs an image the app names or builds, not the one its type picks. */
export const hasOwnImage = (
  { api, type, image, overrides, build }: V4Wire,
  source: "legacy" | "established" = "legacy",
): boolean =>
  [
    source === "established" || api === 4 || readsLegacyTopLevelImage(type) ? image : undefined,
    mapping(overrides).image,
    mapping(overrides).build,
    mapping(build).context,
  ].some((own) => own !== undefined && own !== null);

export const asList = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

export const asStringArray = (value: unknown): ReadonlyArray<string> | undefined => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((item: unknown) => typeof item === "string")) return value;
  return undefined;
};

const CONCATENATED_WIRE_KEYS: ReadonlySet<string> = new Set(["mounts", "artifact", "app"]);

const mergeWire = (left: V4Wire, right: V4Wire): V4Wire =>
  Object.fromEntries(
    [...new Set([...Object.keys(left), ...Object.keys(right)])].map((key) => {
      const previous = Object.hasOwn(left, key) ? left[key] : undefined;
      if (!Object.hasOwn(right, key)) return [key, previous];
      const next = right[key];
      if (CONCATENATED_WIRE_KEYS.has(key) && Array.isArray(previous) && Array.isArray(next)) {
        return [key, [...previous, ...next]];
      }
      return [
        key,
        hasPlainObjectPrototype(previous) && hasPlainObjectPrototype(next) ? mergeWire(previous, next) : next,
      ];
    }),
  );

export const mergePatches = (...patches: ReadonlyArray<LoweringPatch>): LoweringPatch =>
  patches.reduce<LoweringPatch>((merged, next) => {
    const companions = new Map(Object.entries(merged.companions ?? {}));
    for (const [name, service] of Object.entries(next.companions ?? {})) {
      companions.set(name, mergeWire(companions.get(name) ?? {}, service));
    }
    return {
      patch: mergeWire(merged.patch, next.patch),
      ...(merged.companions !== undefined || next.companions !== undefined
        ? { companions: Object.fromEntries(companions) }
        : {}),
      ...(merged.topLevel !== undefined || next.topLevel !== undefined
        ? { topLevel: mergeWire(merged.topLevel ?? {}, next.topLevel ?? {}) }
        : {}),
      diagnostics: [...merged.diagnostics, ...next.diagnostics],
      claims: [...(merged.claims ?? []), ...(next.claims ?? [])],
      ...(merged.blocked === true || next.blocked === true ? { blocked: true as const } : {}),
    };
  }, emptyPatch);

export const blockedPatch = (diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>): LoweringPatch => ({
  patch: {},
  diagnostics,
  blocked: true,
});

/** Whether a recipe wrote this value. An expression that conversion makes of the app's own text reads `env`. */
export const isRecipeExpression = (value: unknown): boolean =>
  typeof value === "string" && value.includes("{{") && !/\benv\./u.test(value);
