import type { ToolingTaskShape } from "@lando/sdk/schema";
import type { NodePackageManagerName } from "./node-package-manager.ts";

const managerCommands = {
  pnpm: ["pnpm", "pnpx"],
  yarn: ["yarn"],
  bun: [],
  npm: ["npm", "npx"],
} as const satisfies Record<NodePackageManagerName, readonly string[]>;

export const nodeManagerTooling = (service: string, manager: NodePackageManagerName = "npm") => {
  return Object.fromEntries(
    managerCommands[manager].map((command) => [
      command,
      {
        cmd: [`/usr/local/bin/${command}`],
        description: `Run ${command} inside the ${service} service.`,
        wrapper: true,
        // Installing dependencies must work before the service's own command can.
        whenStopped: "park",
      } satisfies ToolingTaskShape,
    ]),
  );
};
