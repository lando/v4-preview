import type { TaggedErrorJson } from "@lando/sdk/schema";
import { runtimeRemediation } from "../transport-error.ts";

const socketSetup =
  "Ensure your user-installed Podman is running (e.g. `systemctl --user start podman.socket` on Linux). Verify the socket path or `DOCKER_HOST` env.";
export const podmanSocketUnavailable = `${socketSetup} Run \`lando doctor\` for a full diagnostic.`;
export const podmanDoctor =
  "Run `lando doctor --provider=podman` to inspect the Podman socket, then retry the failing command.";

// Only supersede the known guidance immediately surrounding this socket check.
export const socketAdvice = (diagnostics: readonly (typeof TaggedErrorJson.Type)[]): string[] => {
  const blocks = diagnostics.map((item) => item.remediation);
  for (const [index, item] of diagnostics.entries()) {
    if (
      item._tag !== "ProviderUnavailableError" ||
      item.providerId !== "podman" ||
      item.operation !== "podman-api" ||
      item.remediation !== podmanDoctor
    )
      continue;
    const parent = diagnostics[index - 1];
    if (
      parent?._tag === "ProviderUnavailableError" &&
      parent.providerId === "podman" &&
      parent.operation === "capabilities" &&
      parent.remediation === podmanSocketUnavailable
    ) {
      blocks[index - 1] = socketSetup;
    }
    const cause = diagnostics[index + 1];
    if (
      cause?._tag === "ContainerTransportError" &&
      cause.kind === "connect" &&
      (cause.operation === "podman-api" || cause.operation === "connect") &&
      cause.remediation === runtimeRemediation
    ) {
      blocks[index + 1] = "";
    }
  }
  return blocks;
};
