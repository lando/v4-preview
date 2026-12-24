import { type PluginAddResult, finalizePluginInstall } from "@lando/engine/operations/plugin-install";
import { realPluginPackageRoot } from "@lando/engine/plugins/plugin-package-root";
import {
  CommandInputValidationError,
  ConfigError,
  PluginManifestError,
  PluginPackageOperationError,
  causeMessage,
} from "@lando/sdk/errors";
import { PluginTrustStore as PersistentPluginTrustStore } from "@lando/sdk/services";
import { uiVerdict } from "@lando/sdk/ui";
import { parseGitLocator } from "@lando/source-acquisition/locator";
import { parseNpmPackageSpec } from "@lando/source-acquisition/npm";
import { Effect } from "effect";
import { refreshPluginCommandInputs } from "../plugin-command-inputs-refresh";
import { forgetPluginCommandInputs } from "../plugin-command-inputs-store";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { bunSelfInstall } from "./bun-self-runner";
import type { PluginAddOptions } from "./plugin-add-options";
import { ensureTrust, preflightNpmTrust } from "./plugin-add-trust";
import { acquirePluginPackage, readPackagePostinstallScript } from "./plugin-package-acquisition";
import { failPluginNetworkPolicy, redactPluginPackageError } from "./plugin-package-error";
import { resolvePluginToolingCacheRoot, resolvePluginsRoot } from "./plugin-roots";
import { withPluginSourceSession } from "./plugin-source-session";

export type { PluginAddOptions } from "./plugin-add-options";

const REGISTRY_NAME_RE = /^(@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*(@[^/\\\s:?#@]+)?$/i;

const PLUGIN_ADD_COMMAND_ID = "meta:plugin:add" as const;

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
        new CommandInputValidationError({
          target: PLUGIN_ADD_COMMAND_ID,
          field: "spec",
          kind: "arg",
          reason: "required",
          message: "Plugin spec is required.",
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
      return yield* new CommandInputValidationError({
        target: PLUGIN_ADD_COMMAND_ID,
        field: "spec",
        kind: "arg",
        reason: "invalid",
        message: "A template requirement must name one registry package.",
        remediation: "Use the standalone plugin command for other sources.",
      });
    if (
      git === undefined &&
      (!REGISTRY_NAME_RE.test(options.spec) || options.expectedGitCommit !== undefined)
    ) {
      return yield* Effect.fail(
        new CommandInputValidationError({
          target: PLUGIN_ADD_COMMAND_ID,
          field: "spec",
          kind: "arg",
          reason: "unsupported",
          message: "This source is not supported. Use npm registry specs or a valid Git locator.",
          remediation:
            "Pass a registry spec like `@lando/plugin-php@1.0.0` or a Git repository without embedded credentials.",
        }),
      );
    }

    const pluginsRoot = yield* resolvePluginsRoot(options);
    const persistentStoreOption = yield* Effect.serviceOption(PersistentPluginTrustStore);
    const persistentStore = persistentStoreOption._tag === "Some" ? persistentStoreOption.value : undefined;

    let npmSpec: ReturnType<typeof parseNpmPackageSpec> | undefined;
    if (git === undefined) {
      npmSpec = yield* Effect.try({
        try: () => parseNpmPackageSpec(options.spec),
        catch: (cause) =>
          new PluginPackageOperationError({
            message: `Plugin package resolve failed for ${options.spec}.`,
            commandId: PLUGIN_ADD_COMMAND_ID,
            operation: "resolve",
            packageSpec: options.spec,
            cwd: pluginsRoot,
            detail: cause instanceof Error ? cause.message : String(cause),
            remediation: "Correct the reported package acquisition failure and retry plugin installation.",
          }),
      }).pipe(
        Effect.catchIf(
          (cause): cause is PluginPackageOperationError => cause instanceof PluginPackageOperationError,
          (cause) => redactPluginPackageError(cause).pipe(Effect.flip),
        ),
      );
      yield* preflightNpmTrust(npmSpec.name, options, persistentStore);
    }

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
        ...(npmSpec === undefined ? {} : { npmSpec }),
      }),
    ).pipe(
      Effect.catchIf(
        (cause): cause is PluginPackageOperationError => cause instanceof PluginPackageOperationError,
        (cause) => redactPluginPackageError(cause).pipe(Effect.flip),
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

    // Only read/report postinstall when staging will actually execute it.
    const postinstallScript =
      installed.stagingRoot === undefined
        ? undefined
        : yield* Effect.tryPromise({
            try: () => readPackagePostinstallScript(packageDir),
            catch: (cause) =>
              new PluginPackageOperationError({
                message: `Plugin package extract failed for ${options.spec}.`,
                commandId: PLUGIN_ADD_COMMAND_ID,
                operation: "extract",
                packageSpec: options.spec,
                cwd: packageDir,
                detail: causeMessage(cause),
                remediation: "Check package.json readability in the staged plugin and retry.",
              }),
          });
    const trust = yield* ensureTrust(
      {
        packageName: trustName,
        manifestName: manifest.name,
        version: manifest.version,
        ...(installed.git === undefined ? {} : { gitCommit: installed.git.commit }),
        ...(postinstallScript === undefined ? {} : { postinstallScript }),
      },
      options,
      installed.git === undefined ? persistentStore : undefined,
    );

    if (postinstallScript !== undefined && installed.stagingRoot !== undefined) {
      const postinstallExit = yield* bunSelfInstall({
        cwd: packageDir,
        callerSubsystem: `plugin-install:meta:plugin:add:${manifest.name}`,
      }).pipe(
        Effect.catchTag("BunChildNetworkPolicyError", (error) =>
          failPluginNetworkPolicy(error, {
            commandId: PLUGIN_ADD_COMMAND_ID,
            packageSpec: options.spec,
            cwd: packageDir,
          }),
        ),
      );
      if (postinstallExit.exitCode !== 0) {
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

    const entry = targetDir ?? packageDir;
    const cacheRoot = yield* resolvePluginToolingCacheRoot(options.cacheRoot);
    const previousPath = yield* finalizePluginInstall({
      pluginsRoot,
      entry: {
        name: manifest.name,
        version: manifest.version,
        path: entry,
        ...(installed.git === undefined
          ? { requestedSelector: installed.requestedSelector }
          : { git: installed.git }),
      },
      cacheRoot,
      ...(options.expectedActivation === undefined ? {} : { expectedActivation: options.expectedActivation }),
      ...(options.expectedRegistry === undefined ? {} : { expectedRegistry: options.expectedRegistry }),
      expectedManifest: manifest,
      ...(installed.git !== undefined && (trust.trustSource === "flag" || trust.trustSource === "prompt")
        ? { approvedGitCommit: installed.git.commit }
        : {}),
      ...(targetDir === undefined ? {} : { stagedPath: packageDir }),
    });

    if (previousPath !== undefined && previousPath !== entry) {
      const roots = yield* Effect.promise(() =>
        Promise.all([realPluginPackageRoot(previousPath), realPluginPackageRoot(entry)]).catch(
          () => undefined,
        ),
      );
      if (roots !== undefined && roots[0].canonical !== roots[1].canonical)
        yield* forgetPluginCommandInputs(cacheRoot, roots[0].canonical);
    }

    if (trust.persistTrust && persistentStore !== undefined) {
      yield* persistentStore.trustPlugin(trustName).pipe(
        Effect.catchTag("ConfigError", (error) =>
          Effect.fail(
            new ConfigError({
              message: `Plugin ${manifest.name}@${manifest.version} was installed, but saving persistent trust failed: ${error.message}`,
              remediation: `The plugin is active on disk. Run \`lando plugin:trust ${trustName}\` once the trust store is writable.`,
            }),
          ),
        ),
      );
    }

    yield* refreshPluginCommandInputs({ manifest, packageRoot: entry, cacheRoot });

    return {
      pluginName: manifest.name,
      pluginVersion: manifest.version,
      trustName,
      pluginsRoot,
      entry,
      trustSource: trust.trustSource,
      trustScope: trust.trustScope,
      ...(installed.git === undefined ? {} : { gitCommit: installed.git.commit }),
    };
  },
  Effect.scoped,
  Effect.map((result): PluginAddResult => result),
);

const trustScopeNote = (result: PluginAddResult): string => {
  if (result.trustScope === "persistent") {
    return result.trustSource === "persistent" ? "saved grant" : "saved for updates";
  }
  return result.gitCommit !== undefined ? "this install only" : "this version only";
};

export const renderPluginAddResult = (result: PluginAddResult, ctx?: RenderContext): string =>
  renderUiResult(
    uiVerdict({
      title: `Installed ${result.pluginName}@${result.pluginVersion}`,
      tone: "ok",
      subtitle: `trusted via ${result.trustSource} (${trustScopeNote(result)})`,
      kv: [
        ...(result.gitCommit === undefined ? [] : [{ label: "Git commit", value: result.gitCommit }]),
        { label: "Trust", value: `${result.trustSource} (${trustScopeNote(result)})`, tone: "ok" },
        { label: "Plugins root", value: result.pluginsRoot },
      ],
    }),
    ctx,
    () =>
      [
        `installed: ${result.pluginName}@${result.pluginVersion}`,
        ...(result.gitCommit === undefined ? [] : [`git-commit: ${result.gitCommit}`]),
        `trusted: ${result.trustSource} (${result.trustScope})`,
        `plugins-root: ${result.pluginsRoot}`,
      ].join("\n"),
  );
