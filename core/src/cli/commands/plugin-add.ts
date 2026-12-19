import { type PluginAddResult, finalizePluginInstall } from "@lando/engine/operations/plugin-install";

import {
  ConfigError,
  InteractionCancelledError,
  InteractionRequiredError,
  InteractionUnavailableError,
  NotImplementedError,
  PluginManifestError,
  PluginPackageOperationError,
  PluginTrustRequiredError,
  PromptValidationError,
} from "@lando/sdk/errors";
import { PluginTrustStore as PersistentPluginTrustStore } from "@lando/sdk/services";
import { uiVerdict } from "@lando/sdk/ui";
import { parseGitLocator } from "@lando/source-acquisition/locator";
import { Effect, Schema } from "effect";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { bunSelfInstall } from "./bun-self-runner";
import type { PluginAddOptions } from "./plugin-add-options";
import { ensureTrust, globalTrustStore } from "./plugin-add-trust";
import {
  acquirePluginPackage,
  ensurePluginsRoot,
  packageDeclaresInstallLifecycle,
  packageDeclaresPostinstall,
} from "./plugin-package-acquisition";
import { failPluginNetworkPolicy, redactPluginPackageError } from "./plugin-package-error";
import { resolvePluginToolingCacheRoot, resolvePluginsRoot } from "./plugin-roots";
import { withPluginSourceSession } from "./plugin-source-session";

export type { PluginAddOptions } from "./plugin-add-options";

const REGISTRY_NAME_RE = /^(@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*(@[^/\\\s:?#@]+)?$/i;

const PLUGIN_ADD_COMMAND_ID = "meta:plugin:add" as const;

// Failures the trust decision can raise: a refusal, a trust-store read or write, or the prompt itself.
const isTrustFailure = Schema.is(
  Schema.Union([
    PluginTrustRequiredError,
    ConfigError,
    InteractionRequiredError,
    InteractionCancelledError,
    InteractionUnavailableError,
    PromptValidationError,
  ]),
);

const equalRequirements = (
  left: Readonly<Record<string, string>> | undefined,
  right: Readonly<Record<string, string>> | undefined,
): boolean => {
  const leftEntries = Object.entries(left ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const rightEntries = Object.entries(right ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(leftEntries) === JSON.stringify(rightEntries);
};

export const pluginAdd = Effect.fn("PluginAdd.add")(
  function* (inputOptions: PluginAddOptions) {
    const options: PluginAddOptions = { ...inputOptions };
    if (typeof options.spec !== "string" || options.spec.trim().length === 0) {
      return yield* Effect.fail(
        new NotImplementedError({
          message: "Plugin spec is required.",
          commandId: "meta:plugin:add",
          remediation: "Pass an npm package spec or a Git repository, e.g. `lando plugin:add owner/repo`.",
        }),
      );
    }
    const git = parseGitLocator(options.spec);
    if (
      options.requiredPackage !== undefined &&
      (git !== undefined ||
        options.spec !== options.requiredPackage ||
        !/^(@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(options.spec))
    )
      return yield* new NotImplementedError({
        commandId: "meta:plugin:add",
        message: "A template requirement must name one registry package.",
        remediation: "Use the standalone plugin command for other sources.",
      });
    if (
      git === undefined &&
      (!REGISTRY_NAME_RE.test(options.spec) || options.expectedGitCommit !== undefined)
    ) {
      return yield* Effect.fail(
        new NotImplementedError({
          message: "This source is not supported. Use npm registry specs or a valid Git locator.",
          commandId: "meta:plugin:add",
          remediation:
            "Pass a registry spec like `@lando/plugin-php@1.0.0` or a Git repository without embedded credentials.",
        }),
      );
    }

    const pluginsRoot = options.pluginsRoot ?? (yield* resolvePluginsRoot(options, "meta:plugin:add"));
    yield* Effect.promise(() => ensurePluginsRoot(pluginsRoot));

    const installScope = yield* Effect.scope;
    // Session Scope spans materialize + copy only; plugin staging outlives the
    // source lease and is cleaned by the install scope's finalizer.
    const installed = yield* withPluginSourceSession(options, (session) =>
      acquirePluginPackage({
        options,
        pluginsRoot,
        session,
        installScope,
        ...(git === undefined ? {} : { git }),
      }).pipe(
        Effect.catchIf(
          (cause): cause is PluginPackageOperationError => cause instanceof PluginPackageOperationError,
          (cause) => redactPluginPackageError(cause).pipe(Effect.flip),
        ),
      ),
    );
    const { packageDir, targetDir, manifest, trustName } = installed;
    if (
      options.expectedManifest !== undefined &&
      (manifest.name !== options.expectedManifest.name ||
        manifest.version !== options.expectedManifest.version ||
        !equalRequirements(manifest.requires, options.expectedManifest.requires))
    ) {
      return yield* Effect.fail(
        new PluginManifestError({
          message: `Extracted plugin manifest for ${manifest.name}@${manifest.version} does not match the planned update.`,
          pluginName: manifest.name,
          issues: [{ path: [], message: "name, version, and requires must match the planned metadata" }],
          remediation: "Check that the plugin manifest matches the update metadata.",
        }),
      );
    }

    if (
      options.requiredPackage !== undefined &&
      (yield* Effect.tryPromise({
        try: () => packageDeclaresInstallLifecycle(packageDir),
        catch: () =>
          new PluginManifestError({
            message: "Invalid required plugin lifecycle metadata.",
            pluginName: manifest.name,
            issues: [{ path: ["scripts"], message: "Expected a scripts mapping." }],
            remediation: "Correct the plugin package metadata.",
          }),
      }))
    )
      return yield* new NotImplementedError({
        commandId: "meta:plugin:add",
        message: "A required template plugin declares an install lifecycle script.",
        remediation: `Review and install the plugin separately with lando plugin:add ${options.spec}.`,
      });
    const hasPostinstall = yield* Effect.promise(() => packageDeclaresPostinstall(packageDir));
    const persistentStoreOption = yield* Effect.serviceOption(PersistentPluginTrustStore);
    const persistentStore = persistentStoreOption._tag === "Some" ? persistentStoreOption.value : undefined;
    const trustStoreForRollback = options.trustStore ?? globalTrustStore;
    const hadTrustBefore = installed.git === undefined && trustStoreForRollback.has(trustName);
    const trustSource = yield* Effect.tryPromise({
      try: async (): Promise<PluginAddResult["trustSource"]> => {
        if (installed.git !== undefined) {
          return ensureTrust(
            { packageName: trustName, manifestName: manifest.name, gitCommit: installed.git.commit },
            options,
          );
        }
        if (hasPostinstall && options.trust !== true && options.expectedActivation === undefined) {
          if (trustStoreForRollback.has(trustName)) return "session";
          if (
            persistentStore !== undefined &&
            (await Effect.runPromise(persistentStore.isPluginTrusted(trustName)))
          ) {
            trustStoreForRollback.add(trustName);
            return "persistent";
          }
          return "untrusted";
        }
        return ensureTrust(
          {
            packageName: trustName,
            manifestName: manifest.name,
            ...(options.requiredPackage === undefined ? {} : { requiredVersion: manifest.version }),
          },
          options,
          persistentStore,
        );
      },
      catch: (cause) => cause,
    }).pipe(Effect.catch((cause) => (isTrustFailure(cause) ? Effect.fail(cause) : Effect.die(cause))));

    const rollbackTrust = () => {
      if (
        installed.git === undefined &&
        !hadTrustBefore &&
        trustSource !== "session" &&
        trustSource !== "untrusted"
      ) {
        trustStoreForRollback.delete(trustName);
      }
    };
    if (hasPostinstall && trustSource !== "untrusted" && installed.stagingRoot !== undefined) {
      const postinstallExit = yield* bunSelfInstall({
        cwd: packageDir,
        callerSubsystem: `plugin-install:meta:plugin:add:${manifest.name}`,
      }).pipe(
        Effect.tapError(() => Effect.sync(rollbackTrust)),
        Effect.catchTag("BunChildNetworkPolicyError", (error) =>
          failPluginNetworkPolicy(error, {
            commandId: PLUGIN_ADD_COMMAND_ID,
            packageSpec: options.spec,
            cwd: packageDir,
          }),
        ),
      );
      if (postinstallExit.exitCode !== 0) {
        rollbackTrust();
        return yield* Effect.fail(
          yield* redactPluginPackageError(
            new PluginPackageOperationError({
              message: `Trusted plugin postinstall failed for ${options.spec}.`,
              remediation:
                "Resolve the underlying postinstall error and retry `lando plugin:add` with --trust.",
              commandId: PLUGIN_ADD_COMMAND_ID,
              operation: "postinstall",
              packageSpec: options.spec,
              cwd: packageDir,
              exitCode: postinstallExit.exitCode,
              ...(postinstallExit.mode === "collected"
                ? {}
                : { detail: "Child output was already shown above." }),
            }),
            postinstallExit.mode === "collected" ? postinstallExit : undefined,
          ),
        );
      }
    }

    yield* finalizePluginInstall({
      pluginsRoot,
      entry: {
        name: manifest.name,
        version: manifest.version,
        path: targetDir ?? packageDir,
        ...(installed.git === undefined
          ? { requestedSelector: installed.requestedSelector }
          : { git: installed.git }),
      },
      cacheRoot: yield* resolvePluginToolingCacheRoot(options.cacheRoot),
      ...(options.expectedActivation === undefined ? {} : { expectedActivation: options.expectedActivation }),
      ...(options.expectedRegistry === undefined ? {} : { expectedRegistry: options.expectedRegistry }),
      expectedManifest: manifest,
      ...(installed.git !== undefined && (trustSource === "flag" || trustSource === "prompt")
        ? { approvedGitCommit: installed.git.commit }
        : {}),
      ...(targetDir === undefined ? {} : { stagedPath: packageDir }),
    }).pipe(Effect.tapCause(() => Effect.sync(rollbackTrust)));

    return {
      pluginName: manifest.name,
      pluginVersion: manifest.version,
      trustName,
      pluginsRoot,
      entry: targetDir ?? packageDir,
      trusted: trustSource !== "untrusted",
      trustSource,
      ...(installed.git === undefined ? {} : { gitCommit: installed.git.commit }),
    };
  },
  Effect.scoped,
  Effect.map((result): PluginAddResult => result),
);

export const renderPluginAddResult = (result: PluginAddResult, ctx?: RenderContext): string =>
  renderUiResult(
    uiVerdict({
      title: `Installed ${result.pluginName}@${result.pluginVersion}`,
      tone: result.trusted ? "ok" : "warn",
      subtitle: result.trusted ? `trusted (${result.trustSource})` : "untrusted",
      kv: [
        ...(result.gitCommit === undefined ? [] : [{ label: "Git commit", value: result.gitCommit }]),
        { label: "Trust", value: result.trustSource, tone: result.trusted ? "ok" : "warn" },
        { label: "Plugins root", value: result.pluginsRoot },
      ],
      ...(result.trusted ? {} : { nextSteps: [`lando meta:plugin:trust ${result.trustName}`] }),
    }),
    ctx,
    () =>
      [
        `installed: ${result.pluginName}@${result.pluginVersion}`,
        ...(result.gitCommit === undefined ? [] : [`git-commit: ${result.gitCommit}`]),
        `trusted: ${result.trustSource}`,
        `plugins-root: ${result.pluginsRoot}`,
        ...(result.trusted
          ? []
          : [
              `remediation: run \`lando meta:plugin:trust ${result.trustName}\` to allow the plugin postinstall path.`,
            ]),
      ].join("\n"),
  );
