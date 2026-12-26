import { createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import tls from "node:tls";
import type { ManagedPodmanNetwork } from "@lando/container-runtime/podman/managed-invocation";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError, isErrnoCode } from "@lando/sdk/errors";
import { type NetworkTrustPlan, proxyVariables } from "@lando/sdk/network-trust";
import type { PluginStateStore } from "@lando/sdk/plugins";
import type { RegistryMirrors } from "@lando/sdk/schema";
import type { RuntimeNetworkSettingsShape } from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { Effect, Schema } from "effect";
import { escapeTomlString } from "./runtime-config.ts";

export interface RuntimeNetwork {
  readonly settings: RuntimeNetworkSettingsShape;
  /**
   * Keys the digest that tells one set of settings from another. The digest sits in files people
   * paste into bug reports, and a plain hash of a proxy URL would let a reader test password guesses.
   */
  readonly digestKey: Effect.Effect<string, ProviderUnavailableError>;
}

/** Whether Lando config sets anything for the runtime to apply. */
export const hasNetworkSettings = ({ proxy, ca, registryMirrors }: RuntimeNetworkSettingsShape): boolean =>
  proxy !== undefined || ca !== undefined || registryMirrors !== undefined;

/** The settings with every certificate read. */
export interface LoadedRuntimeNetwork {
  readonly proxy?: NetworkTrustPlan["proxy"];
  readonly ca?: { readonly trustHost: boolean; readonly certificates: ReadonlyArray<string> };
  readonly registryMirrors?: RegistryMirrors;
}

const networkError = (message: string, remediation: string, cause: unknown) =>
  new ProviderUnavailableError({ providerId: "lando", operation: "setup", message, remediation, cause });

export const makeDigestKey = (stateStore: PluginStateStore): RuntimeNetwork["digestKey"] =>
  stateStore
    .open({
      key: "runtime-network-key.json",
      schema: Schema.String,
      version: 1,
      codec: "json",
      mode: 0o600,
      lock: "advisory",
      onCorrupt: "discard",
      onVersionMismatch: "discard",
    })
    .pipe(
      Effect.flatMap((bucket) =>
        bucket.mutate((current) =>
          Effect.sync(() => {
            if (current !== null) return { _tag: "Keep", result: current } as const;
            const value = randomBytes(32).toString("hex");
            return { _tag: "Set", value, result: value } as const;
          }),
        ),
      ),
      mapFailures((cause) =>
        networkError(
          "Could not read or create the key that tracks the Lando runtime's network settings.",
          storeErrorRemediation(
            cause,
            "Verify the provider-lando plugin state directory is writable, then retry.",
          ),
          cause,
        ),
      ),
    );

export const keyedDigest = (key: string, content: string): string =>
  createHmac("sha256", key).update(content).digest("hex");

export const loadRuntimeNetwork = Effect.fnUntraced(function* ({
  proxy,
  ca,
  registryMirrors,
}: RuntimeNetworkSettingsShape): Effect.fn.Return<LoadedRuntimeNetwork, ProviderUnavailableError> {
  return {
    ...(proxy === undefined ? {} : { proxy }),
    ...(ca === undefined ? {} : { ca: { trustHost: ca.trustHost, certificates: yield* ca.certificates } }),
    ...(registryMirrors === undefined ? {} : { registryMirrors }),
  };
});

/** One digest per meaning: registry order never matters, mirror order does. */
export const runtimeNetworkDigest = (key: string, { proxy, ca, registryMirrors }: LoadedRuntimeNetwork) =>
  keyedDigest(
    key,
    JSON.stringify([
      proxy === undefined ? null : [proxy.http ?? null, proxy.https ?? null, proxy.noProxy],
      ca === undefined ? null : [ca.trustHost, ca.certificates],
      Object.entries(registryMirrors ?? {}).sort(([left], [right]) => (left < right ? -1 : 1)),
    ]),
  );

const PROXY_VARIABLES = ["http_proxy", "https_proxy", "all_proxy", "no_proxy"].flatMap((name) => [
  name,
  name.toUpperCase(),
]);

/** Every proxy variable, undefined where the configured proxy must hide an inherited value. */
export const configuredProxyEnv = (
  proxy: NetworkTrustPlan["proxy"],
): Readonly<Record<string, string | undefined>> => ({
  ...Object.fromEntries(PROXY_VARIABLES.map((name) => [name, undefined])),
  ...proxyVariables(proxy, []),
});

/** `registries.conf` entries that try each mirror, in order, before the registry itself. */
export const registryMirrorsToml = (mirrors: RegistryMirrors): string =>
  Object.entries(mirrors)
    .map(([registry, locations]) =>
      [
        `[[registry]]\nlocation = "${escapeTomlString(registry)}"\n`,
        ...locations.map((mirror) => {
          const location = escapeTomlString(mirror.replace(/^https?:\/\//u, ""));
          return `[[registry.mirror]]\nlocation = "${location}"\n${mirror.startsWith("http://") ? "insecure = true\n" : ""}`;
        }),
      ].join("\n"),
    )
    .join("\n");

export const managedPodmanNetwork = (
  key: string,
  configDir: string,
  network: LoadedRuntimeNetwork,
): ManagedPodmanNetwork => ({
  digest: runtimeNetworkDigest(key, network),
  ...(network.ca === undefined
    ? {}
    : { ca: { bundlePath: caBundlePath(configDir), trustHost: network.ca.trustHost } }),
});

/** Alone in its directory, so the directory can stand in for the host's certificate directories. */
export const caBundlePath = (configDir: string): string =>
  `${configDir.replace(/\/+$/u, "")}/ca/ca-bundle.pem`;

// Where Go, and so Podman, looks for the host's roots on Linux, in its order.
const HOST_ROOT_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/pki/tls/cacert.pem",
  "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
  "/etc/ssl/cert.pem",
] as const;

const readHostRoots = async (inherited: string | undefined): Promise<string> => {
  for (const path of [...(inherited ? [inherited] : []), ...HOST_ROOT_BUNDLES]) {
    try {
      return await readFile(path, "utf8");
    } catch (cause) {
      if (!isErrnoCode(cause, "ENOENT")) throw cause;
    }
  }
  return tls.rootCertificates.join("\n");
};

/**
 * Writes the certificates the service about to launch trusts, or removes them when none are
 * configured. `SSL_CERT_FILE` replaces Go's bundle, so the host's roots go in the same file. They
 * come from the `SSL_CERT_FILE` the service would otherwise inherit, when there is one.
 */
export const writeCaBundle = (
  configDir: string,
  ca: LoadedRuntimeNetwork["ca"],
  env: Readonly<Record<string, string | undefined>>,
): Effect.Effect<void, ProviderUnavailableError> =>
  Effect.tryPromise({
    try: async () => {
      const path = caBundlePath(configDir);
      if (ca === undefined) {
        await rm(dirname(path), { recursive: true, force: true });
        return;
      }
      const certificates = [
        ...(ca.trustHost ? [await readHostRoots(env.SSL_CERT_FILE)] : []),
        ...ca.certificates,
      ];
      await mkdir(dirname(path), { recursive: true, mode: 0o755 });
      await writeFileAtomic(path, `${certificates.map((pem) => pem.trim()).join("\n")}\n`, { mode: 0o644 });
    },
    catch: (cause) =>
      networkError(
        "Failed to write the certificates the Lando runtime trusts.",
        "Verify the Lando runtime config directory is writable, then retry.",
        cause,
      ),
  });
