import { LandofileValidationError } from "@lando/sdk/errors";
import type { LandofileShape, ProviderCapabilities, ServiceConfig } from "@lando/sdk/schema";
import { Effect } from "effect";
import { clonePlannedDraft, networksWithoutAliases } from "./clone-draft.ts";
import { imageLacksInstallShell, parentImage } from "./clone-image.ts";
import type { PlannedServiceDraft } from "./service-types.ts";

export const materializeDerivedServiceDrafts = Effect.fnUntraced(function* (input: {
  readonly services: LandofileShape["services"];
  readonly byName: ReadonlyMap<string, PlannedServiceDraft>;
  readonly parentNetworksByName: ReadonlyMap<string, ServiceConfig["networks"]>;
  readonly appRoot: string;
  readonly capabilities: ProviderCapabilities;
  readonly primary: string | undefined;
}) {
  const { services, byName, parentNetworksByName, appRoot, capabilities, primary } = input;
  const drafts: PlannedServiceDraft[] = [];
  const parentNetworks = new Map<string, ServiceConfig["networks"]>();
  for (const [name, config] of Object.entries(services ?? {})) {
    const { from, command } = config;
    if (from === undefined) continue;
    const refuse = (issue: { field: string; reason: string; message: string; suggestion: string }) =>
      new LandofileValidationError({
        file: appRoot,
        message: issue.message,
        remediation: issue.suggestion,
        issues: [
          {
            path: ["services", name, issue.field],
            reason: `derived-service.${issue.reason}`,
            message: issue.message,
            suggestion: issue.suggestion,
          },
        ],
      });
    const parent = byName.get(from);
    if (parent === undefined)
      return yield* refuse({
        field: "from",
        reason: "missing-parent",
        message: "The derived service has no ordinary parent.",
        suggestion: "Set from to an ordinary service in this app.",
      });
    const executable = typeof command === "string" ? command : command?.[0];
    if (command === undefined || executable === undefined || executable.trim() === "")
      return yield* refuse({
        field: "command",
        reason: "blank-command",
        message: "A derived service needs a nonblank command.",
        suggestion: "Set command to a shell string or an argv list starting with an executable.",
      });
    const authoredArtifact = parent.authoredArtifact;
    const image =
      authoredArtifact?.kind === "build" ? undefined : (parentImage(parent.draft) ?? authoredArtifact?.ref);
    if (typeof command === "string" && imageLacksInstallShell(image))
      return yield* refuse({
        field: "command",
        reason: "unsupported-image",
        message: "The parent image has no shell to run this derived service command.",
        suggestion: "Use an argv command or choose a parent image that includes sh.",
      });
    drafts.push(
      clonePlannedDraft(
        parent,
        { name, from, command, authored: { config, primary: name === primary } },
        capabilities,
      ),
    );
    parentNetworks.set(name, networksWithoutAliases(parentNetworksByName.get(from)));
  }
  return { drafts, parentNetworks };
});
