import { PluginTrustRequiredError } from "@lando/sdk/errors";
import type { PluginTrustStore as PersistentPluginTrustStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { makePromiseInteractionPrompter } from "../../interaction/prompter";
import { makeInteractionService } from "../../interaction/service";
import type { PluginAddOptions, PluginTrustStore } from "./plugin-add-options";

export const globalTrustStore: PluginTrustStore = new Set<string>();

const trustRequired = (
  plugin: string,
  options: PluginAddOptions,
  reason: PluginTrustRequiredError["reason"],
  gitCommit?: string,
): PluginTrustRequiredError =>
  new PluginTrustRequiredError({
    plugin,
    reason,
    message:
      reason === "declined"
        ? `Plugin ${plugin} was not installed because you declined to trust it as host code.`
        : `Plugin ${plugin} runs as trusted host code, and Lando cannot ask you to trust it without an interactive terminal.`,
    remediation:
      gitCommit !== undefined
        ? `Review ${plugin} at Git commit ${gitCommit}, then repeat the install with --trust. Git approval applies only to this installation.`
        : options.requiredPackage !== undefined
          ? `Review ${plugin}, then retry and approve it, or install it first with \`lando plugin:add ${plugin} --trust\`.`
          : `Review ${plugin}, then re-run \`lando plugin:add ${options.spec} --trust\`, or save trust first with \`lando plugin:trust ${plugin}\`.`,
  });

export const ensureTrust = async (
  identity: {
    readonly packageName: string;
    readonly manifestName: string;
    readonly requiredVersion?: string;
    readonly postinstall?: boolean;
    readonly gitCommit?: string;
  },
  options: PluginAddOptions,
  persistentStore?: typeof PersistentPluginTrustStore.Service,
): Promise<"flag" | "persistent" | "prompt" | "session"> => {
  const store = options.trustStore ?? globalTrustStore;
  const trustName = identity.packageName;
  const { gitCommit } = identity;
  if (options.requiredPackage === undefined && gitCommit === undefined && store.has(trustName))
    return "session";
  if (
    options.requiredPackage === undefined &&
    gitCommit === undefined &&
    persistentStore !== undefined &&
    (await Effect.runPromise(persistentStore.isPluginTrusted(trustName)))
  ) {
    store.add(trustName);
    return "persistent";
  }
  if (options.requiredPackage === undefined && options.trust === true) {
    if (gitCommit !== undefined) return "flag";
    store.add(trustName);
    if (persistentStore !== undefined) await Effect.runPromise(persistentStore.trustPlugin(trustName));
    return "flag";
  }
  if (options.nonInteractive === true) throw trustRequired(trustName, options, "non-interactive", gitCommit);
  const ok =
    options.prompter === undefined
      ? await (options.interaction ?? makePromiseInteractionPrompter(makeInteractionService())).confirm({
          message:
            gitCommit === undefined
              ? `Plugin ${identity.manifestName}${identity.requiredVersion === undefined ? "" : `@${identity.requiredVersion}`} will run as TRUSTED HOST CODE${identity.postinstall === true ? ", starting with its postinstall script" : ""}.\nTrust this plugin for the current Lando session?`
              : `Plugin ${identity.manifestName} from ${options.spec} at ${gitCommit} will run as TRUSTED HOST CODE.\nTrust this installation only?`,
          name: "trust",
          default: false,
        })
      : await options.prompter.confirmTrust({
          pluginName: identity.manifestName,
          spec: options.spec,
          ...(gitCommit === undefined ? {} : { gitCommit }),
        });
  if (!ok) throw trustRequired(trustName, options, "declined", gitCommit);
  if (gitCommit === undefined) store.add(trustName);
  return "prompt";
};
