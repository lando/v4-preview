import type { EngineHttpRequest } from "./engine-api.ts";

export interface WaitDialect {
  readonly request: (containerName: string, signal?: AbortSignal) => EngineHttpRequest;
  readonly decodeExitCode: (json: unknown) => number | undefined;
}

export interface PullRequestOptions {
  readonly platform?: string;
}

export interface ImagePlatform {
  readonly os: string;
  readonly architecture: string;
  readonly variant?: string;
}

export interface PullDialect {
  readonly request: (reference: string, options?: PullRequestOptions) => EngineHttpRequest;
  readonly frameError: (frame: unknown) => string | undefined;
  readonly inspect?: {
    readonly request: (reference: string) => EngineHttpRequest;
    /**
     * Asks about one platform of an image, for an image store that keeps several under one id. A 404
     * means the store lacks it. Any other answer proves nothing, because an older engine cannot say.
     */
    readonly platformRequest?: (reference: string, platform: ImagePlatform) => EngineHttpRequest;
    readonly decodeDigest: (json: unknown, reference: string) => string | undefined;
  };
}

export type EngineDialect = "libpod" | "docker";

/** The `HostConfig.LogConfig` of a container create request. */
export interface ContainerLogConfig {
  readonly Type?: string;
  readonly Config: Readonly<Record<string, string>>;
}

export interface LifecycleDialect {
  readonly engine: EngineDialect;
  readonly wait: WaitDialect;
  /**
   * Log storage for a service container whose plan authors no `logging`: about 30 MB, so a
   * service that logs heavily cannot fill the disk. Authored `logging` replaces it whole.
   */
  readonly defaultLogConfig: ContainerLogConfig;
  readonly defaultSysctls: Readonly<Record<string, string>>;
  /**
   * How service containers join the shared Lando network.
   *
   * `create-body` lists every network in the container create request. `connect-after-create`
   * lists only the app network there and attaches the shared network after creation for Docker
   * Engine API versions that honor only the first endpoint configuration.
   */
  readonly sharedNetworkAttachment: "create-body" | "connect-after-create";
  /**
   * Optional teardown-time prune of app-scoped volumes. Absence means the provider has no trusted
   * ownership-complete prune endpoint, so teardown removes only the plan's own volumes.
   */
  readonly volumePrune?: { readonly enabled: true };
}

export const parseImagePlatform = (platform: string): ImagePlatform | undefined => {
  const parts = platform.split("/");
  if (parts.length < 2 || parts.length > 3 || parts.some((part) => part.length === 0)) return undefined;
  const [os, architecture, variant] = parts;
  if (os === undefined || architecture === undefined) return undefined;
  return {
    os,
    architecture,
    ...(variant === undefined ? {} : { variant }),
  };
};

const appendQuery = (path: `/${string}`, params: ReadonlyArray<readonly [string, string]>): `/${string}` => {
  if (params.length === 0) return path;
  const extra = params
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return `${path}${path.includes("?") ? "&" : "?"}${extra}`;
};

const dockerPlatformQuery = (platform: string | undefined): ReadonlyArray<readonly [string, string]> =>
  platform === undefined || platform.length === 0 ? [] : [["platform", platform]];

const libpodPlatformQuery = (platform: string | undefined): ReadonlyArray<readonly [string, string]> => {
  if (platform === undefined || platform.length === 0) return [];
  const parsed = parseImagePlatform(platform);
  if (parsed === undefined) return [];
  return [
    ["OS", parsed.os],
    ["Arch", parsed.architecture],
    ...(parsed.variant === undefined ? [] : ([["Variant", parsed.variant]] as const)),
  ];
};

export const parseImageReference = (
  reference: string,
): { readonly fromImage: string; readonly tag: string } => {
  const digestSeparator = reference.lastIndexOf("@");
  const taggedReference = digestSeparator === -1 ? reference : reference.slice(0, digestSeparator);
  const lastSlash = taggedReference.lastIndexOf("/");
  const tagSeparator = taggedReference.lastIndexOf(":");
  const hasTag = tagSeparator > lastSlash;
  const fromImage = hasTag ? taggedReference.slice(0, tagSeparator) : taggedReference;
  if (digestSeparator !== -1) return { fromImage, tag: reference.slice(digestSeparator + 1) };
  return { fromImage, tag: hasTag ? taggedReference.slice(tagSeparator + 1) : "latest" };
};

const objectString = (value: unknown, key: "error" | "message"): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate =
    key === "error"
      ? "error" in value
        ? value.error
        : undefined
      : "message" in value
        ? value.message
        : undefined;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
};

const registryDigest = (value: unknown): string | undefined =>
  typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_+.-]*:[a-zA-Z0-9=_-]+$/.test(value) ? value : undefined;

const normalizeImageRepo = (repo: string): string => {
  const slash = repo.indexOf("/");
  if (slash === -1) return `docker.io/library/${repo}`;
  const first = repo.slice(0, slash);
  if (first === "docker.io" || first === "index.docker.io") {
    const name = repo.slice(slash + 1);
    return `docker.io/${name.includes("/") ? name : `library/${name}`}`;
  }
  if (first.includes(".") || first.includes(":") || first === "localhost") return repo;
  return `docker.io/${repo}`;
};

const reposMatch = (requested: string, candidate: string): boolean =>
  normalizeImageRepo(requested) === normalizeImageRepo(candidate);

const digestForRequestedRepo = (entries: readonly unknown[], reference: string): string | undefined => {
  const requested = parseImageReference(reference).fromImage;
  const digests = entries.flatMap((entry) => {
    if (typeof entry !== "string") return [];
    const match = /^([^@\s]+)@([a-zA-Z][a-zA-Z0-9_+.-]*:[a-zA-Z0-9=_-]+)$/.exec(entry);
    if (match?.[1] === undefined || match[2] === undefined) return [];
    const candidate = parseImageReference(match[1]).fromImage;
    return reposMatch(requested, candidate) ? [match[2]] : [];
  });
  const pinned = reference.includes("@") ? reference.slice(reference.lastIndexOf("@") + 1) : undefined;
  return pinned !== undefined && digests.includes(pinned) ? pinned : digests[0];
};

/** Registry digest for the requested repo. Local image ids are not registry digests. */
export const decodeImageInspectDigest = (json: unknown, reference: string): string | undefined => {
  if (typeof json !== "object" || json === null) return undefined;
  if ("RepoDigests" in json && Array.isArray(json.RepoDigests)) {
    const fromRepo = digestForRequestedRepo(json.RepoDigests, reference);
    if (fromRepo !== undefined) return fromRepo;
    if (json.RepoDigests.length > 0 && "Digest" in json) return registryDigest(json.Digest);
  }
  return undefined;
};

/** Accept only a finite integer exit code (rejects NaN, floats, and sentinel negatives). */
const decodeValidExitCode = (value: unknown): number | undefined => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
};

/**
 * Docker wait body is `{ StatusCode, Error? }`. Moby can return both under HTTP 200; a non-null
 * Error means the StatusCode is not trustworthy process evidence.
 * @see https://github.com/moby/moby/blob/v28.5.2/api/server/router/container/container_routes.go
 */
const dockerWaitHasError = (json: object): boolean =>
  "Error" in json && json.Error !== null && json.Error !== undefined;

export const dockerWaitDialect: WaitDialect = {
  request: (containerName, signal) => ({
    method: "POST",
    path: `/containers/${encodeURIComponent(containerName)}/wait`,
    ...(signal === undefined ? {} : { signal }),
  }),
  decodeExitCode: (json) => {
    if (typeof json !== "object" || json === null) return undefined;
    // Reject Error before accepting StatusCode (Moby may send both under 200).
    if (dockerWaitHasError(json)) return undefined;
    if (!("StatusCode" in json)) return undefined;
    return decodeValidExitCode(json.StatusCode);
  },
};

export const libpodWaitDialect: WaitDialect = {
  request: (containerName, signal) => ({
    method: "POST",
    path: `/libpod/containers/${encodeURIComponent(containerName)}/wait`,
    ...(signal === undefined ? {} : { signal }),
  }),
  decodeExitCode: (json) => decodeValidExitCode(json),
};

export const libpodLifecycleDialect: LifecycleDialect = {
  engine: "libpod",
  wait: libpodWaitDialect,
  // The pinned Podman 6.0.1 starts the log file over at `max-size`, so one file holds the
  // whole budget. Name the file driver because journald's limits are journal-wide.
  defaultLogConfig: { Type: "k8s-file", Config: { "max-size": "30m" } },
  defaultSysctls: { "net.ipv4.ip_unprivileged_port_start": "0" },
  sharedNetworkAttachment: "create-body",
  volumePrune: { enabled: true },
};

export const dockerLifecycleDialect: LifecycleDialect = {
  engine: "docker",
  wait: dockerWaitDialect,
  // Docker checks log options against the driver, so the driver is named. `json-file` rotates
  // only when a create request asks: three files of 10 MB.
  defaultLogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
  defaultSysctls: {},
  sharedNetworkAttachment: "connect-after-create",
};

export const dockerPullDialect: PullDialect = {
  request: (reference, options) => {
    const parsed = parseImageReference(reference);
    return {
      method: "POST",
      path: appendQuery(
        `/images/create?fromImage=${encodeURIComponent(parsed.fromImage)}&tag=${encodeURIComponent(parsed.tag)}`,
        dockerPlatformQuery(options?.platform),
      ),
    };
  },
  frameError: (frame) => {
    if (typeof frame !== "object" || frame === null) return undefined;
    const detail = "errorDetail" in frame ? frame.errorDetail : undefined;
    if (typeof detail === "string" && detail.length > 0) return detail;
    return objectString(detail, "message") ?? objectString(frame, "error");
  },
  inspect: {
    request: (reference) => ({
      method: "GET",
      path: `/images/${encodeURIComponent(reference)}/json`,
    }),
    // A daemon older than API 1.49 ignores the parameter and answers for any platform it holds.
    platformRequest: (reference, platform) => ({
      method: "GET",
      path: `/images/${encodeURIComponent(reference)}/json?platform=${encodeURIComponent(JSON.stringify(platform))}`,
      minimumApiVersions: ["1.49"],
    }),
    decodeDigest: decodeImageInspectDigest,
  },
};

export const libpodPullDialect: PullDialect = {
  request: (reference, options) => ({
    method: "POST",
    path: appendQuery(
      `/libpod/images/pull?reference=${encodeURIComponent(reference)}&pullProgress=true`,
      libpodPlatformQuery(options?.platform),
    ),
  }),
  frameError: (frame) => objectString(frame, "error"),
  inspect: {
    request: (reference) => ({
      method: "GET",
      path: `/libpod/images/${encodeURIComponent(reference)}/json`,
    }),
    decodeDigest: decodeImageInspectDigest,
  },
};
