import { causeMessage } from "@lando/sdk/errors";
import { Effect } from "effect";

import { loadEmbeddedAuthoringKit } from "./embedded.ts";
import { authoringError } from "./manifest.ts";
import type { AuthoringKitPlan } from "./plan.ts";

export interface AuthoringKitSource {
  /** `embedded` inside a compiled binary; `workspace` when Lando runs from its checkout. */
  readonly origin: "embedded" | "workspace";
  readonly plan: AuthoringKitPlan;
}

/**
 * A compiled binary reads the kit it carries and never walks `node_modules`. The
 * workspace packer is imported dynamically and only in source mode.
 */
export const loadAuthoringKitSource = (
  pluginRoot: string,
): Effect.Effect<AuthoringKitSource, import("@lando/sdk/errors").PluginAuthoringError> =>
  Effect.tryPromise({
    try: async (): Promise<AuthoringKitSource> => {
      if (Bun.isStandaloneExecutable) return { origin: "embedded", plan: await loadEmbeddedAuthoringKit() };
      const workspace = await import("./plan-source.ts");
      return { origin: "workspace", plan: await workspace.loadWorkspaceAuthoringKit() };
    },
    catch: (cause: unknown) =>
      authoringError({
        pluginRoot,
        message: `Unable to read the plugin authoring dependency payload: ${causeMessage(cause)}`,
        remediation:
          "In a Lando checkout, run `bun run codegen` (its sdk-declarations entry) and `bun install`; a compiled binary needs a reinstall.",
      }),
  });
