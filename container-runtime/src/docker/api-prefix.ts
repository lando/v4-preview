import {
  type DockerApiNegotiationFail,
  dockerApiVersionFromPrefix,
  extractDockerDaemonApiRange,
  isDockerApiVersionRejection,
  negotiateDockerApiVersion,
  parseDockerApiVersionOverride,
} from "./api-version.ts";

export type DockerApiPrefixSource = "explicit" | "env" | "negotiated" | "preferred";

export interface ResolvedDockerApiPrefix {
  readonly prefix: string;
  readonly source: DockerApiPrefixSource;
  readonly version?: string;
}

export interface DockerApiPrefixLearnResult {
  readonly prefix: string;
  readonly retry: boolean;
  readonly failure?: DockerApiNegotiationFail;
}

const prefixCache = new Map<string, ResolvedDockerApiPrefix>();
const daemonApiVersionCache = new Map<string, string>();
const prefixFlights = new Map<string, Promise<void>>();

export const resetDockerApiPrefixCache = (): void => {
  prefixCache.clear();
  daemonApiVersionCache.clear();
  prefixFlights.clear();
};

export const peekDockerApiPrefix = (key: string): ResolvedDockerApiPrefix | undefined => prefixCache.get(key);

export const peekDockerDaemonApiVersion = (key: string): string | undefined => daemonApiVersionCache.get(key);

export const rememberDockerApiPrefix = (key: string, resolved: ResolvedDockerApiPrefix): void => {
  prefixCache.set(key, resolved);
};

export const forgetDockerApiPrefix = (key: string): void => {
  prefixCache.delete(key);
  daemonApiVersionCache.delete(key);
};

export const resolvedPrefix = (prefix: string, source: DockerApiPrefixSource): ResolvedDockerApiPrefix => {
  const version = dockerApiVersionFromPrefix(prefix);
  return version === undefined ? { prefix, source } : { prefix, source, version };
};

const settledOrAborted = async (flight: Promise<void>, signal: AbortSignal): Promise<void> => {
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(new DOMException("Docker API request aborted.", "AbortError"));
  if (signal.aborted) onAbort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([flight, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
};

export const runDockerApiPrefixFlight = async <A>(
  key: string,
  owner: () => Promise<A>,
  waiter: () => Promise<A>,
  signal: AbortSignal,
): Promise<A> => {
  const existing = prefixFlights.get(key);
  if (existing !== undefined) {
    await settledOrAborted(existing, signal);
    return waiter();
  }
  let release = (): void => undefined;
  const flight = new Promise<void>((resolve) => {
    release = resolve;
  });
  prefixFlights.set(key, flight);
  try {
    return await owner();
  } finally {
    if (prefixFlights.get(key) === flight) prefixFlights.delete(key);
    release();
  }
};

/**
 * Long-lived Docker requests (container wait) must not own the prefix single-flight: an unresolved
 * flight holds every other request behind the wait body. Callers settle the prefix first, then arm.
 */
export const isDockerWaitRequest = (input: { readonly method: string; readonly path: string }): boolean =>
  input.method === "POST" && /^\/containers\/[^/?]+\/wait(?:\?|$)/u.test(input.path);

export const isDockerApiPrefixFailure = (
  value: ResolvedDockerApiPrefix | DockerApiNegotiationFail,
): value is DockerApiNegotiationFail => "ok" in value && value.ok === false;

export const dockerApiPrefixFromEnv = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): DockerApiNegotiationFail | ResolvedDockerApiPrefix | undefined => {
  const raw = env.DOCKER_API_VERSION;
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = parseDockerApiVersionOverride(raw);
  if (!parsed.ok) return parsed;
  return { prefix: parsed.prefix, source: "env", version: parsed.version };
};

export const resolveInitialDockerApiPrefix = (input: {
  readonly endpointKey: string;
  readonly explicitPrefix?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly preferredPrefix: string;
}): DockerApiNegotiationFail | ResolvedDockerApiPrefix => {
  const cached = peekDockerApiPrefix(input.endpointKey);
  if (cached !== undefined) return cached;
  if (input.explicitPrefix !== undefined && input.explicitPrefix !== "") {
    const resolved = resolvedPrefix(input.explicitPrefix, "explicit");
    if (resolved.version !== undefined) {
      const parsed = parseDockerApiVersionOverride(resolved.version);
      if (!parsed.ok) return parsed;
    }
    rememberDockerApiPrefix(input.endpointKey, resolved);
    return resolved;
  }
  const fromEnv = dockerApiPrefixFromEnv(input.env);
  if (fromEnv !== undefined) {
    if (isDockerApiPrefixFailure(fromEnv)) return fromEnv;
    rememberDockerApiPrefix(input.endpointKey, fromEnv);
    return fromEnv;
  }
  return resolvedPrefix(input.preferredPrefix, "preferred");
};

export const learnDockerApiPrefix = (input: {
  readonly endpointKey: string;
  readonly usedPrefix: string;
  readonly usedSource: DockerApiPrefixSource;
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
}): DockerApiPrefixLearnResult => {
  const advertised = extractDockerDaemonApiRange({ headers: input.headers ?? {} }).apiVersion;
  if (advertised !== undefined) daemonApiVersionCache.set(input.endpointKey, advertised);
  if (input.usedSource === "explicit" || input.usedSource === "env") {
    return { prefix: input.usedPrefix, retry: false };
  }

  const success = input.status >= 200 && input.status < 300;
  if (success && input.usedPrefix !== "") {
    // A 2xx proves this prefix. Keep it even when the daemon advertises a lower
    // ApiVersion (Podman compat) or omits MinAPIVersion on the successful retry.
    rememberDockerApiPrefix(input.endpointKey, resolvedPrefix(input.usedPrefix, "negotiated"));
    return { prefix: input.usedPrefix, retry: false };
  }

  if (!isDockerApiVersionRejection(input.status, input.body)) {
    return { prefix: peekDockerApiPrefix(input.endpointKey)?.prefix ?? input.usedPrefix, retry: false };
  }

  forgetDockerApiPrefix(input.endpointKey);
  if (advertised !== undefined) daemonApiVersionCache.set(input.endpointKey, advertised);
  const range = extractDockerDaemonApiRange({
    ...(input.headers === undefined ? {} : { headers: input.headers }),
    body: input.body,
  });
  if (range.minApiVersion === undefined) {
    return { prefix: input.usedPrefix, retry: false };
  }

  const negotiation = negotiateDockerApiVersion(range);
  if (!negotiation.ok) return { prefix: input.usedPrefix, retry: false, failure: negotiation };

  const resolved: ResolvedDockerApiPrefix = {
    prefix: negotiation.prefix,
    source: "negotiated",
    version: negotiation.version,
  };
  rememberDockerApiPrefix(input.endpointKey, resolved);
  return {
    prefix: negotiation.prefix,
    retry: negotiation.prefix !== input.usedPrefix,
  };
};
