import { posix } from "node:path";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import {
  type AppPlanBase,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  type LandoCommandWarning,
  type ServicePlan,
  clonedServiceParent,
} from "@lando/sdk/schema";
import { quoteYamlScalar, yamlMappingKeyText } from "@lando/sdk/yaml";
import { Effect, Option, Schema } from "effect";
import type { EngineHttpRequest, EngineHttpResponse } from "./engine-api.ts";
import { PROVIDER_LABEL, VOLUME_INSTANCE_LABEL } from "./labels.ts";
import { NativeVolumeSchema } from "./native-volume-identity.ts";

const SCRATCH_PLAN_EXTENSION_KEY = "@lando/core/scratch";
const ENGINE_GENERATED_VOLUME_NAME = /^[0-9a-f]{64}$/u;

/** Canonical container path, or undefined for one no `storage:` entry could name. */
const containerPath = (value: unknown): string | undefined => {
  if (typeof value !== "string" || !value.startsWith("/")) return undefined;
  if (!value.isWellFormed() || escapeDiagnosticText(value) !== value) return undefined;
  // Quoting does not stop a Landofile expression from being evaluated.
  if (value.includes("${") || value.includes("{{")) return undefined;
  const path = posix.normalize(value).replace(/\/+$/u, "");
  return path === "" ? "/" : path;
};

/** `Config.Volumes` of an image inspect. The field is advisory, so malformed metadata reads as none. */
export const imageVolumePaths = (volumes: unknown): ReadonlyArray<string> =>
  typeof volumes !== "object" || volumes === null || Array.isArray(volumes)
    ? []
    : [...new Set(Object.keys(volumes).flatMap((path) => containerPath(path) ?? []))].sort();

/** Whether the Landofile author can choose storage for this service. */
export const authorChoosesStorage = (plan: AppPlanBase, service: ServicePlan): boolean =>
  plan.id !== "global" &&
  plan.extensions[SCRATCH_PLAN_EXTENSION_KEY] === undefined &&
  clonedServiceParent(service) === undefined;

export type VolumeWarning = Extract<LandoCommandWarning, { readonly code: "LANDO_IMAGE_VOLUME_UNMAPPED" }>;

/**
 * Data stores the service type added. A type that added one has already decided where the service's
 * data lives; a cache or a generated dependency environment decides nothing about it.
 */
const typeDataStores = (plan: AppPlanBase, service: ServicePlan): ReadonlyArray<string> => {
  const rebuilt = new Set([
    ...plan.stores.filter((store) => store.kind === "cache").map((store) => store.name),
    ...Object.values(plan.services)
      .filter((job) => job.extensions[DEPENDENCY_ENVIRONMENT_EXTENSION_KEY] !== undefined)
      .flatMap((job) => job.mounts.flatMap((mount) => (mount.type === "volume" ? [mount.store] : []))),
  ]);
  return service.mounts.flatMap((mount) =>
    mount.type === "volume" && mount.origin === "service" && !rebuilt.has(mount.store) ? [mount.store] : [],
  );
};

/** Whether a new container's image volumes are the author's to map. */
export const authorMapsImageVolumes = (plan: AppPlanBase, service: ServicePlan): boolean =>
  typeDataStores(plan, service).length === 0;

const isMounted = (service: ServicePlan, path: string): boolean =>
  service.mounts.some((mount) => containerPath(mount.target) === path);

interface PredecessorVolumes {
  /** Paths of volumes proven to be engine-created, for the apply result. */
  readonly anonymous: ReadonlyArray<string>;
  /** Paths whose contents the replacement may lose. */
  readonly atRisk: ReadonlyArray<string>;
  /** Names of every volume it mounted. */
  readonly mounted: ReadonlySet<string>;
}

/**
 * Reads the volumes the container being replaced has, before its removal may delete them. An engine
 * names an anonymous volume with 64 hex digits, so any other name is a named volume and survives. A
 * hex name proves nothing by itself, so only labels rule out a Lando store.
 */
export const predecessorVolumes = Effect.fnUntraced(function* <E, R>(input: {
  readonly plan: AppPlanBase;
  readonly body: unknown;
  readonly request: (request: EngineHttpRequest) => Effect.Effect<EngineHttpResponse, E, R>;
}): Effect.fn.Return<PredecessorVolumes, never, R> {
  const { body } = input;
  const mounts = typeof body === "object" && body !== null ? Reflect.get(body, "Mounts") : undefined;
  if (!Array.isArray(mounts)) return { anonymous: [], atRisk: [], mounted: new Set() };
  const stores = new Set<unknown>(input.plan.stores.map((store) => store.name));
  const anonymous: string[] = [];
  const unproven: string[] = [];
  const mounted = new Set<string>();
  for (const mount of mounts) {
    if (typeof mount !== "object" || mount === null || Reflect.get(mount, "Type") !== "volume") continue;
    const destination = containerPath(Reflect.get(mount, "Destination"));
    if (destination === undefined) continue;
    const name = Reflect.get(mount, "Name");
    if (typeof name !== "string") {
      unproven.push(destination);
      continue;
    }
    mounted.add(name);
    if (stores.has(name) || !ENGINE_GENERATED_VOLUME_NAME.test(name)) continue;
    const observed = yield* Effect.option(
      input.request({ method: "GET", path: `/volumes/${encodeURIComponent(name)}` }),
    );
    const volume = Option.filter(observed, ({ status }) => status === 200).pipe(
      Option.flatMap((response) =>
        Schema.decodeUnknownOption(Schema.fromJsonString(NativeVolumeSchema))(response.body),
      ),
      Option.filter((decoded) => decoded.Name === name),
    );
    if (Option.isNone(volume)) {
      unproven.push(destination);
      continue;
    }
    const labels = volume.value.Labels;
    const landoCreated =
      labels?.[VOLUME_INSTANCE_LABEL] !== undefined || labels?.[PROVIDER_LABEL] !== undefined;
    if (!landoCreated) anonymous.push(destination);
  }
  return { anonymous, atRisk: [...anonymous, ...unproven], mounted };
});

/** A `from:` service takes its storage from the service it names and rejects its own. */
const storageOwner = (service: ServicePlan): string => {
  const source = service.provenance?.derivedFrom;
  return typeof source === "string" ? source : String(service.name);
};

const storageEntry = (service: ServicePlan, path: string): string =>
  [
    "add this to your Landofile:",
    "services:",
    `  ${yamlMappingKeyText(storageOwner(service), "  ")}:`,
    "    storage:",
    `      - ${quoteYamlScalar(path)}`,
  ].join("\n");

/** One warning per image volume path the new container keeps only for its own lifetime. */
export const createdVolumeWarnings = (
  service: ServicePlan,
  imageVolumes: ReadonlyArray<string>,
): ReadonlyArray<VolumeWarning> =>
  imageVolumes
    // A root VOLUME is real metadata for build routing, but no storage entry can name it.
    .filter((path) => path !== "/" && !isMounted(service, path))
    .map((path) => ({
      code: "LANDO_IMAGE_VOLUME_UNMAPPED",
      message: `Service ${service.name} has no lasting storage for ${path}. Files there can be lost when Lando replaces or removes its container, such as on \`lando rebuild\`, \`lando destroy\`, or a \`lando start\` after you change the service.`,
      remediation: `To keep them, ${storageEntry(service, path)}\nAdd it before you store anything important, because it doesn't move files already in ${path}. If you don't need to keep them, change nothing.`,
      context: { service: String(service.name), target: path, action: "created" },
    }));

/** One warning per path whose files the replacement may lose; none when the type's own stores carry over. */
export const replacedVolumeWarnings = (
  plan: AppPlanBase,
  service: ServicePlan,
  predecessor: PredecessorVolumes,
): ReadonlyArray<VolumeWarning> => {
  const stores = typeDataStores(plan, service);
  if (stores.length > 0 && stores.every((store) => predecessor.mounted.has(store))) return [];
  return predecessor.atRisk
    .filter((path) => path !== "/")
    .map((path) => ({
      code: "LANDO_IMAGE_VOLUME_UNMAPPED",
      message: `Lando is replacing service ${service.name}'s container. Files the old container kept in ${path} may be lost, because they were stored with that container and don't move to the new one.`,
      remediation:
        stores.length === 0 && !isMounted(service, path)
          ? `To keep files there from now on, ${storageEntry(service, path)}\nIt doesn't move or bring back files written before you add it.`
          : "Restore any files you need from a backup.",
      context: { service: String(service.name), target: path, action: "replaced" },
    }));
};
