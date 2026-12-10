import { PluginTrustRequiredError } from "@lando/sdk/errors";
import type { PluginTrustStore as PersistentPluginTrustStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { makePromiseInteractionPrompter } from "../../interaction/prompter";
import { makeInteractionService } from "../../interaction/service";
import type { PluginAddOptions, PluginTrustStore } from "./plugin-add-options";

export const globalTrustStore: PluginTrustStore = new Set<string>();

const trustRequired = (
  plugin: string,
  spec: string,
  reason: PluginTrustRequiredError["reason"],
): PluginTrustRequiredError =>
  new PluginTrustRequiredError({
    plugin,
    reason,
    message:
      reason === "declined"
        ? `Plugin ${plugin} was not installed because you declined to trust it as host code.`
        : `Plugin ${plugin} runs as trusted host code, and Lando cannot ask you to trust it without an interactive terminal.`,
    remediation: `Review ${plugin}, then re-run \`lando plugin:add ${spec} --trust\`, or save trust first with \`lando plugin:trust ${plugin}\`.`,
  });

export const ensureTrust = async (
  identity: { readonly packageName: string; readonly manifestName: string },
  options: PluginAddOptions,
  persistentStore?: typeof PersistentPluginTrustStore.Service,
): Promise<"flag" | "persistent" | "prompt" | "session"> => {
  const store = options.trustStore ?? globalTrustStore;
  const trustName = identity.packageName;
  if (store.has(trustName)) return "session";
  if (
    persistentStore !== undefined &&
    (await Effect.runPromise(persistentStore.isPluginTrusted(trustName)))
  ) {
    store.add(trustName);
    return "persistent";
  }
  if (options.trust === true) {
    store.add(trustName);
    if (persistentStore !== undefined) await Effect.runPromise(persistentStore.trustPlugin(trustName));
    return "flag";
  }
  if (options.nonInteractive === true) throw trustRequired(trustName, options.spec, "non-interactive");
  const ok =
    options.prompter === undefined
      ? await (options.interaction ?? makePromiseInteractionPrompter(makeInteractionService())).confirm({
          message: `Plugin ${identity.manifestName} will run as TRUSTED HOST CODE.\nTrust this plugin for the current Lando session?`,
          name: "trust",
          default: false,
        })
      : await options.prompter.confirmTrust({ pluginName: identity.manifestName, spec: options.spec });
  if (!ok) throw trustRequired(trustName, options.spec, "declined");
  store.add(trustName);
  return "prompt";
};
