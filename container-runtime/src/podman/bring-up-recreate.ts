import {
  AGENT_SOCKET_CONTAINER_DIR,
  type AppPlanBase,
  type BindMountPlan,
  type ServiceChangeFact,
  type ServicePlan,
  landoServiceNetworkAttachments,
} from "@lando/sdk/schema";
import { Result } from "effect";
import type { LabelledService } from "../create-fingerprint.ts";
import { CREATE_CONFIG_LABEL } from "../create-fingerprint.ts";
import type { EngineDialect } from "../dialect.ts";
import { normalizeImageRef } from "../image-list.ts";
import { sameImageId } from "../image-pull.ts";
import { HOST_PROXY_CONTRACT_LABEL, PARKED_LABEL, SSH_AGENT_OVERLAY_LABEL } from "../labels.ts";
import { commonContainerLabels, fingerprintPlannedPublishPorts } from "../plan.ts";
import { preparedInlineSource } from "../private-file-mounts.ts";
import type { ServiceLoweringError } from "../service-lowering-error.ts";

// Private SSH sidecar protocol: the optional POSIX host socket bind endpoint.
const SSH_SIDECAR_HOST_SOCKET_DIRECTORY = "/ssh-auth";

export type BringUpRecreateReason =
  | "publish-port"
  | "bind-source"
  | "network"
  | "park"
  | "unpark"
  | "config"
  | "secret-file";

export interface BringUpInspectSnapshot {
  readonly publishFingerprint?: string | undefined;
  readonly bindSources?: Readonly<Record<string, string>> | ReadonlyMap<string, string> | undefined;
  readonly networkNames?: ReadonlyArray<string> | ReadonlySet<string> | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
  /** The image reference the container was created from. */
  readonly imageRef?: string | undefined;
  /** The id of the image the container runs. */
  readonly imageId?: string | undefined;
}

const sourceLookup = (
  sources: BringUpInspectSnapshot["bindSources"],
): ((target: string) => string | undefined) => {
  if (sources === undefined) return () => undefined;
  if (sources instanceof Map) return (target) => sources.get(target);
  return (target) => {
    const value = Reflect.get(sources, target);
    return typeof value === "string" ? value : undefined;
  };
};

const networkLookup = (names: BringUpInspectSnapshot["networkNames"]): ReadonlySet<string> | undefined => {
  if (names === undefined) return undefined;
  return names instanceof Set ? names : new Set(names);
};

export const inspectBindSources = (body: unknown): Readonly<Record<string, string>> | undefined => {
  const sources: Record<string, string> = {};
  if (typeof body !== "object" || body === null) return undefined;
  const mounts = Reflect.get(body, "Mounts");
  if (!Array.isArray(mounts)) return undefined;
  for (const mount of mounts) {
    if (typeof mount !== "object" || mount === null) continue;
    const target = Reflect.get(mount, "Destination");
    const type = Reflect.get(mount, "Type");
    if (
      (target === AGENT_SOCKET_CONTAINER_DIR.ssh || target === AGENT_SOCKET_CONTAINER_DIR.gpg) &&
      typeof type === "string"
    ) {
      const source = Reflect.get(mount, type === "volume" ? "Name" : "Source");
      if (typeof source === "string") sources[target] = `${type}:${source}`;
      continue;
    }
    if (type !== "bind") continue;
    const source = Reflect.get(mount, "Source");
    if (typeof target === "string" && typeof source === "string") sources[target] = source;
  }
  return sources;
};

export const inspectNetworkNames = (body: unknown): ReadonlyArray<string> | undefined => {
  if (typeof body !== "object" || body === null) return undefined;
  const settings = Reflect.get(body, "NetworkSettings");
  if (typeof settings !== "object" || settings === null) return undefined;
  const networks = Reflect.get(settings, "Networks");
  if (typeof networks !== "object" || networks === null || Array.isArray(networks)) return undefined;
  return Object.keys(networks);
};

export const inspectContainerLabels = (body: unknown): Readonly<Record<string, string>> => {
  if (typeof body !== "object" || body === null) return {};
  const config: unknown = Reflect.get(body, "Config");
  if (typeof config !== "object" || config === null) return {};
  const labels: unknown = Reflect.get(config, "Labels");
  if (typeof labels !== "object" || labels === null || Array.isArray(labels)) return {};
  return Object.fromEntries(
    Object.entries(labels).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
};

export const inspectImageRef = (body: unknown): string | undefined => {
  if (typeof body !== "object" || body === null) return undefined;
  const config: unknown = Reflect.get(body, "Config");
  const image: unknown =
    typeof config === "object" && config !== null ? Reflect.get(config, "Image") : undefined;
  return typeof image === "string" ? image : undefined;
};

export const bindSourceChanged = (service: ServicePlan, inspected: BringUpInspectSnapshot): boolean => {
  const source = sourceLookup(inspected.bindSources);
  for (const target of Object.values(AGENT_SOCKET_CONTAINER_DIR)) {
    const agentMount = service.mounts.find((mount) => mount.target === target);
    let agentSource: string | undefined;
    if (agentMount !== undefined) {
      switch (agentMount.type) {
        case "bind":
          agentSource = `bind:${agentMount.source}`;
          break;
        case "volume":
          agentSource = `volume:${agentMount.store}`;
          break;
        case "tmpfs":
          agentSource = "tmpfs:";
          break;
        case "inline":
          agentSource = `bind:${preparedInlineSource(agentMount)}`;
          break;
        default:
          agentMount satisfies never;
      }
    }
    if (agentSource !== source(target)) return true;
  }
  if (
    service.mounts.some((mount) => mount.type === "volume" && mount.target === AGENT_SOCKET_CONTAINER_DIR.ssh)
  ) {
    const hostSocketMount = service.mounts.find(
      (mount): mount is BindMountPlan =>
        mount.type === "bind" && mount.target === SSH_SIDECAR_HOST_SOCKET_DIRECTORY,
    );
    if (hostSocketMount?.source !== source(SSH_SIDECAR_HOST_SOCKET_DIRECTORY)) return true;
  }
  return false;
};

export const plannedNetworkMissing = (
  plan: AppPlanBase,
  service: ServicePlan,
  inspected: BringUpInspectSnapshot,
): boolean => {
  const names = networkLookup(inspected.networkNames);
  return (
    names !== undefined && landoServiceNetworkAttachments(plan, service).some(({ name }) => !names.has(name))
  );
};

export const publishPortMismatch = (plan: ServicePlan, inspected: BringUpInspectSnapshot): boolean => {
  const published = plan.endpoints.flatMap((endpoint) => (endpoint.kind === "published" ? [endpoint] : []));
  const plannedFingerprint = fingerprintPlannedPublishPorts(published);
  const inspectFingerprint = inspected.publishFingerprint ?? "";
  return (
    plannedFingerprint.length > 0 &&
    inspectFingerprint.length > 0 &&
    inspectFingerprint !== plannedFingerprint
  );
};

/**
 * Why a container's create config differs from the plan's: `park` or `unpark` when the plan only
 * switches between the service's own process and Lando's holder, otherwise `config`. The existing
 * container matches the plan with its process mode flipped back exactly when nothing else changed.
 * A parked plan carries no healthcheck or readiness, so parking a service that declares one
 * cannot be told apart from other drift and reports `config`.
 */
export const createConfigDrift = (
  plan: AppPlanBase,
  service: ServicePlan,
  inspected: BringUpInspectSnapshot,
  options: {
    readonly engine?: EngineDialect;
    readonly isContainer?: (candidate: LabelledService) => boolean;
  } = {},
): "park" | "unpark" | "config" => {
  const wasParked = inspected.labels?.[PARKED_LABEL] === "true";
  if (wasParked === (service.parked === true)) return "config";
  const { parked: _parked, ...normal } = service;
  const previousMode: ServicePlan = wasParked ? { ...service, parked: true } : normal;
  const isContainer =
    options.isContainer ??
    (({ labels }: LabelledService) =>
      labels[CREATE_CONFIG_LABEL] === inspected.labels?.[CREATE_CONFIG_LABEL]);
  return Result.match(commonContainerLabels(plan, previousMode, undefined, options.engine), {
    // A mode that cannot be lowered, such as a parked one without the helper bind, made no container.
    onFailure: () => "config",
    onSuccess: (labels) =>
      !isContainer({ plan, service: previousMode, labels }) ? "config" : wasParked ? "unpark" : "park",
  });
};

/**
 * An image without a registry digest gives the create fingerprint nothing that changes when its tag
 * moves or a rebuild reuses its name, so a database service compares the image the engine read with
 * the one its container runs.
 */
const databaseImageMoved = (service: ServicePlan, inspected: BringUpInspectSnapshot): boolean => {
  const checked = service.dataVersion?.series?.imageId;
  return (
    checked !== undefined &&
    inspected.imageId !== undefined &&
    service.artifact?.kind === "ref" &&
    service.artifact.digest === undefined &&
    !sameImageId(checked, inspected.imageId)
  );
};

/** Both names come from Lando's own builds, whose name changes with every input of the build. */
const builtFromOtherInputs = (service: ServicePlan, inspected: BringUpInspectSnapshot): boolean => {
  if (service.artifact?.kind !== "ref" || service.artifact.origin !== "build") return false;
  const [current, planned] = [inspected.imageRef ?? "", service.artifact.ref].map(normalizeImageRef);
  return current?.startsWith("lando-build-") === true && current !== planned;
};

/**
 * Whether an open fact can still change the create-config fingerprint this plan gives. An open image
 * cannot be judged by the one the container has: its inspect rewrites the name and gives no digest.
 */
export const fingerprintIsOpen = (
  expected: Readonly<Record<string, string>>,
  inspected: BringUpInspectSnapshot,
  open: ReadonlySet<ServiceChangeFact>,
): boolean =>
  open.has("image-build") ||
  open.has("route-urls") ||
  open.has("private-file-copies") ||
  // Without an agent the service starts without the overlay's `known_hosts` mount.
  (open.has("agent-forwarding") &&
    expected[SSH_AGENT_OVERLAY_LABEL] !== undefined &&
    inspected.labels?.[SSH_AGENT_OVERLAY_LABEL] === undefined);

/**
 * Why a container has to be replaced, whatever the `open` facts turn out to be. An apply passes none,
 * because its plan has settled them all.
 */
export const bringUpRecreateReasons = (
  plan: AppPlanBase,
  service: ServicePlan,
  inspected: BringUpInspectSnapshot,
  open: ReadonlySet<ServiceChangeFact> = new Set(),
  engine: EngineDialect = "libpod",
): Result.Result<ReadonlyArray<BringUpRecreateReason>, ServiceLoweringError> =>
  Result.map(commonContainerLabels(plan, service, undefined, engine), (expectedLabels) => {
    const reasons: BringUpRecreateReason[] = [];
    if (publishPortMismatch(service, inspected)) reasons.push("publish-port");
    // The contract label digests everything a container sees of host-proxy (binds, env, shim), so
    // enabling, disabling, or changing it needs a new container; a new session behind it does not.
    if (
      (!open.has("agent-forwarding") && bindSourceChanged(service, inspected)) ||
      (!open.has("host-proxy") &&
        inspected.labels?.[HOST_PROXY_CONTRACT_LABEL] !== expectedLabels[HOST_PROXY_CONTRACT_LABEL])
    ) {
      reasons.push("bind-source");
    }
    if (plannedNetworkMissing(plan, service, inspected)) reasons.push("network");
    const created = inspected.labels?.[CREATE_CONFIG_LABEL];
    if (created !== undefined && fingerprintIsOpen(expectedLabels, inspected, open)) {
      const imageChanged = open.has("image-build") ? builtFromOtherInputs : databaseImageMoved;
      if (imageChanged(service, inspected)) reasons.push("config");
    } else if (created !== expectedLabels[CREATE_CONFIG_LABEL]) {
      reasons.push(createConfigDrift(plan, service, inspected, { engine }));
    } else if (databaseImageMoved(service, inspected)) {
      reasons.push("config");
    }
    return reasons;
  });
