import type { StartFailureRemediation } from "@lando/container-runtime/podman/bring-up";
import { normalizeHostPlatform } from "@lando/paths";
import type { HostPlatform } from "@lando/sdk/schema";

const NFT_REMEDIATION =
  "Netavark could not find nft. Run `lando setup` so Lando can provision nft into the managed runtime, then retry `lando start`. Do not install nft by hand and do not set network_backend=pasta.";

export const isManagedNftMissingMessage = (message: string): boolean =>
  /unable to execute ["']nft["']/iu.test(message) || /nftables error:.*\bnft\b/iu.test(message);

const detailBody = (details: unknown): string => {
  if (typeof details !== "object" || details === null || !("body" in details)) return "";
  const body = details.body;
  return typeof body === "string" ? body : "";
};

export const startFailureRemediation = (
  { message, details, publishRefusal, service }: Parameters<StartFailureRemediation>[0],
  platform: HostPlatform = "linux",
): string | undefined => {
  const haystack = `${message}\n${detailBody(details)}`;
  if (isManagedNftMissingMessage(haystack)) return NFT_REMEDIATION;
  if (service !== "traefik" || publishRefusal === undefined) return undefined;
  const ports = publishRefusal.hostPorts;
  switch (publishRefusal.reason) {
    case "permission-denied":
      return `The engine refused to publish router port ${ports.join(", ")}. Run \`lando setup\`, or \`lando start\` in an app with routes, so Lando selects ports this engine can publish.`;
    case "occupied": {
      if (platform === "win32") {
        return `The managed Windows Podman machine could not publish Traefik's loopback port (${ports.join(", ")}). Run \`lando global:stop\`, then retry \`lando start\`. If the conflict remains, inspect the selected ports with \`lando doctor\` and configure available router ports.`;
      }
      const loopbacks = ports.map((port) => `127.0.0.1:${port}`).join(", ");
      return `A leftover rootlessport may be holding a Traefik loopback port (${loopbacks}). Run \`lando global:stop\`. If that does not release the port, check what is listening before retrying. Run \`lando setup\` if the managed runtime is broken.`;
    }
    default:
      return publishRefusal.reason satisfies never;
  }
};

export const makeLandoStartFailureRemediation =
  (platform: HostPlatform): StartFailureRemediation =>
  (input) =>
    startFailureRemediation(input, platform);

export const landoStartFailureRemediation = makeLandoStartFailureRemediation(normalizeHostPlatform());
