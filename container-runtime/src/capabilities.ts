import { mapFailures } from "@lando/sdk/command-result";
import { ProviderCapabilityError } from "@lando/sdk/errors";
import {
  type AgentSocketDelivery,
  type AgentSocketProviderCapabilities,
  type ComposePreservedPathKey,
  type HostPlatform,
  ProviderCapabilities,
  type ProviderCapabilities as ProviderCapabilitiesShape,
  hostPlatformFamily,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import { redactDetails, standaloneSecretsRedactor } from "./redact.ts";

export type HostProxyCapabilities = NonNullable<ProviderCapabilitiesShape["hostProxy"]>;
export type HostProxyContainerTarget = HostProxyCapabilities["containerTargets"][number];

export const decodeProviderCapabilitiesFor = (providerId: string) => (input: unknown) =>
  Schema.decodeUnknownEffect(ProviderCapabilities)(input).pipe(
    mapFailures(
      (cause) =>
        new ProviderCapabilityError({
          providerId,
          operation: "capabilities",
          message: `provider-${providerId} returned invalid ProviderCapabilities.`,
          capability: "ProviderCapabilities",
          requiredValue: "@lando/sdk/schema ProviderCapabilities",
          ...(input === undefined
            ? {}
            : { actualValue: redactDetails(input, standaloneSecretsRedactor({})) }),
          cause,
          remediation:
            "Choose a provider that supports `ProviderCapabilities`, or remove that requirement from the app.",
        }),
    ),
  );

export const agentSocketCapabilities = (
  delivery: AgentSocketDelivery | undefined,
): AgentSocketProviderCapabilities | undefined => (delivery === undefined ? undefined : { delivery });

export const hostProxyContainerTargets = (arch?: string): ReadonlyArray<HostProxyContainerTarget> => {
  if (arch === "x64" || arch === "amd64" || arch === "x86_64") {
    return [{ os: "linux", arch: "x64" }];
  }
  if (arch === "arm64" || arch === "aarch64") return [{ os: "linux", arch: "arm64" }];
  return [];
};

export const hostProxyCapabilities = (
  platform: HostPlatform,
  containerTargets: ReadonlyArray<HostProxyContainerTarget>,
  windowsGateway: string,
): HostProxyCapabilities | undefined => {
  const tcpHostGateway = hostPlatformFamily(platform) === "win32" ? windowsGateway : undefined;
  if (containerTargets.length === 0 && tcpHostGateway === undefined) return undefined;
  return {
    containerTargets,
    ...(tcpHostGateway === undefined ? {} : { tcpHostGateway }),
  };
};

export const engineInfoArchitecture = (info: unknown): string | undefined => {
  if (typeof info !== "object" || info === null) return undefined;
  const host = "host" in info ? info.host : undefined;
  if (typeof host === "object" && host !== null && "arch" in host && typeof host.arch === "string") {
    return host.arch;
  }
  return "Architecture" in info && typeof info.Architecture === "string" ? info.Architecture : undefined;
};

// Podman lists registered binfmt targets. Registration alone cannot authorize planning.
const isArm64PodmanInfo = Schema.is(
  Schema.Struct({
    host: Schema.Struct({
      os: Schema.Literal("linux"),
      arch: Schema.Literal("arm64"),
      emulatedArchitectures: Schema.Array(Schema.String),
    }),
  }),
);

export const podmanAmd64Registration = (info: unknown, observedAt: "provider-selection" | "status-check") =>
  isArm64PodmanInfo(info) && info.host.emulatedArchitectures.includes("linux/amd64")
    ? { amd64Registration: observedAt }
    : {};

/**
 * Whether the live engine runs rootless, read from either API shape: Podman
 * reports `host.security.rootless`, Docker reports it as a `name=rootless`
 * security option. Undefined when the response carries neither.
 */
export const engineInfoRootless = (info: unknown): boolean | undefined => {
  if (typeof info !== "object" || info === null) return undefined;
  const host = "host" in info ? info.host : undefined;
  if (typeof host === "object" && host !== null) {
    const security = "security" in host ? host.security : undefined;
    if (typeof security === "object" && security !== null && "rootless" in security) {
      const rootless = security.rootless;
      if (typeof rootless === "boolean") return rootless;
    }
  }
  const options = "SecurityOptions" in info ? info.SecurityOptions : undefined;
  if (Array.isArray(options)) {
    return options.some((option) => typeof option === "string" && option === "name=rootless");
  }
  return undefined;
};

/**
 * Whether the live Docker daemon remaps container ids through a daemon user
 * namespace (`userns-remap`). Docker reports it as a `name=userns` security
 * option. Undefined when the response carries no SecurityOptions.
 */
export const engineInfoUsernsRemap = (info: unknown): boolean | undefined => {
  const options =
    typeof info === "object" && info !== null && "SecurityOptions" in info ? info.SecurityOptions : undefined;
  if (!Array.isArray(options)) return undefined;
  return options.some(
    (option) => typeof option === "string" && (option === "name=userns" || option.startsWith("name=userns,")),
  );
};

/** A provider's verdict on one preserved path: realized, or withheld with the step that enables it. */
export type PreservedPathVerdict =
  | { readonly _tag: "supported" }
  | { readonly _tag: "withheld"; readonly remediation: string };

/**
 * Records one preserved path's verdict on a declaration. Entries for every other path, supported
 * or withheld, stay as the declaration had them.
 */
export const withPreservedPathVerdict = (
  capabilities: ProviderCapabilitiesShape,
  key: ComposePreservedPathKey,
  verdict: PreservedPathVerdict,
): ProviderCapabilitiesShape => {
  const supported = (capabilities.composePreservedPaths?.supported ?? []).filter((entry) => entry !== key);
  const withheld = (capabilities.composePreservedPaths?.withheld ?? []).filter((entry) => entry.key !== key);
  switch (verdict._tag) {
    case "supported":
      return {
        ...capabilities,
        composePreservedPaths: {
          supported: [...supported, key],
          ...(withheld.length === 0 ? {} : { withheld }),
        },
      };
    case "withheld":
      return {
        ...capabilities,
        composePreservedPaths: {
          supported,
          withheld: [...withheld, { key, remediation: verdict.remediation }],
        },
      };
    default:
      return verdict satisfies never;
  }
};

export interface ProviderCapabilityConstants {
  readonly bindMounts: ProviderCapabilitiesShape["bindMounts"];
  readonly buildSecrets?: ProviderCapabilitiesShape["buildSecrets"];
  readonly secretFiles?: ProviderCapabilitiesShape["secretFiles"];
  readonly bindMountPerformance: ProviderCapabilitiesShape["bindMountPerformance"];
  readonly volumeSnapshot?: ProviderCapabilitiesShape["volumeSnapshot"];
  readonly dataRootResources?: ProviderCapabilitiesShape["dataRootResources"];
  readonly volumeArchive?: ProviderCapabilitiesShape["volumeArchive"];
  readonly volumeSubpath?: ProviderCapabilitiesShape["volumeSubpath"];
  readonly serviceFileCopy?: ProviderCapabilitiesShape["serviceFileCopy"];
  readonly serviceHealth: ProviderCapabilitiesShape["serviceHealth"];
  readonly artifactBuild?: ProviderCapabilitiesShape["artifactBuild"];
  readonly artifactPull?: ProviderCapabilitiesShape["artifactPull"];
  readonly artifactExport?: ProviderCapabilitiesShape["artifactExport"];
  readonly artifactImport?: ProviderCapabilitiesShape["artifactImport"];
  readonly ephemeralMounts?: ProviderCapabilitiesShape["ephemeralMounts"];
  readonly tlsCertificates: ProviderCapabilitiesShape["tlsCertificates"];
  readonly rootless: ProviderCapabilitiesShape["rootless"];
  readonly projectUserMapping?: ProviderCapabilitiesShape["projectUserMapping"];
  readonly bindOwnership?: ProviderCapabilitiesShape["bindOwnership"];
  readonly serializesVolumeCopyUp?: ProviderCapabilitiesShape["serializesVolumeCopyUp"];
  readonly architectureEmulation?: ProviderCapabilitiesShape["architectureEmulation"];
  readonly composeSpec: ProviderCapabilitiesShape["composeSpec"];
  readonly composeKnobs?: ProviderCapabilitiesShape["composeKnobs"];
  readonly composeProjectFields?: ProviderCapabilitiesShape["composeProjectFields"];
  readonly composePreservedPaths?: ProviderCapabilitiesShape["composePreservedPaths"];
  readonly composeServiceFields?: ProviderCapabilitiesShape["composeServiceFields"];
  readonly authoredNetworks?: ProviderCapabilitiesShape["authoredNetworks"];
  readonly appNetworkAttach?: ProviderCapabilitiesShape["appNetworkAttach"];
  readonly providerExtensions: ProviderCapabilitiesShape["providerExtensions"];
  readonly hostProxy?: ProviderCapabilitiesShape["hostProxy"];
  readonly agentSocket?: AgentSocketProviderCapabilities;
}

export const buildProviderCapabilities = (
  constants: ProviderCapabilityConstants,
): ProviderCapabilitiesShape =>
  Schema.decodeSync(ProviderCapabilities)({
    artifactBuild: constants.artifactBuild ?? false,
    artifactPull: constants.artifactPull ?? false,
    buildSecrets: constants.buildSecrets ?? false,
    buildSsh: false,
    multiServiceApply: true,
    serviceExec: true,
    ephemeralServiceRun: true,
    serviceInit: true,
    parkedServices: true,
    serviceLogs: true,
    serviceLogSources: true,
    serviceHealth: constants.serviceHealth,
    hostReachability: "emulated",
    sharedCrossAppNetwork: true,
    ...(constants.authoredNetworks === undefined ? {} : { authoredNetworks: constants.authoredNetworks }),
    ...(constants.appNetworkAttach === undefined ? {} : { appNetworkAttach: constants.appNetworkAttach }),
    persistentStorage: true,
    bindMounts: constants.bindMounts,
    ...(constants.secretFiles === undefined ? {} : { secretFiles: constants.secretFiles }),
    bindMountPerformance: constants.bindMountPerformance,
    copyOnWriteAppRoot: false,
    serializesVolumeCopyUp: constants.serializesVolumeCopyUp ?? false,
    volumeSnapshot: constants.volumeSnapshot ?? "none",
    ...(constants.dataRootResources === undefined ? {} : { dataRootResources: constants.dataRootResources }),
    volumeArchive: constants.volumeArchive ?? true,
    ...(constants.volumeSubpath === undefined ? {} : { volumeSubpath: constants.volumeSubpath }),
    serviceFileCopy: constants.serviceFileCopy ?? "exec",
    artifactExport: constants.artifactExport ?? false,
    artifactImport: constants.artifactImport ?? false,
    ephemeralMounts: constants.ephemeralMounts ?? false,
    hostPortPublish: "proxy",
    routeProvider: false,
    tlsCertificates: constants.tlsCertificates,
    rootless: constants.rootless,
    privilegedServices: false,
    architectureEmulation: constants.architectureEmulation ?? false,
    projectUserMapping: constants.projectUserMapping ?? "unsupported",
    bindOwnership: constants.bindOwnership ?? "unknown",
    composeSpec: constants.composeSpec,
    composeKnobs: constants.composeKnobs ?? { supported: [] },
    ...(constants.composeProjectFields === undefined
      ? {}
      : { composeProjectFields: constants.composeProjectFields }),
    ...(constants.composeServiceFields === undefined
      ? {}
      : { composeServiceFields: constants.composeServiceFields }),
    ...(constants.composePreservedPaths === undefined
      ? {}
      : { composePreservedPaths: constants.composePreservedPaths }),
    providerExtensions: constants.providerExtensions,
    ...(constants.hostProxy === undefined ? {} : { hostProxy: constants.hostProxy }),
    ...(constants.agentSocket === undefined ? {} : { agentSocket: constants.agentSocket }),
  });
