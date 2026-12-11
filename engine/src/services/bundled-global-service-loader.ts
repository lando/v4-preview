import { importAuthorModule } from "@lando/landofile/author-modules";
import { mapFailures } from "@lando/sdk/command-result";
import { GlobalAppError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import { type GlobalServiceContribution, ServiceConfig } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import { bundledPluginModules } from "../composition.ts";

export interface PendingGlobalServiceContribution {
  readonly contribution: GlobalServiceContribution;
  readonly plugin: string;
}

export interface GlobalServiceModuleLoader {
  readonly load: (entry: PendingGlobalServiceContribution) => Effect.Effect<ServiceConfig, GlobalAppError>;
}

interface BundledGlobalServiceLoaderDeps {
  readonly modules: ReadonlyArray<LandoPluginModule>;
  readonly fallback?: GlobalServiceModuleLoader;
}

const loaderError = (message: string, remediation: string, cause?: unknown): GlobalAppError =>
  new GlobalAppError({
    message,
    operation: "regenerateDist",
    remediation,
    ...(cause === undefined ? {} : { cause }),
  });

const decodeServiceConfig = (
  value: unknown,
  message: string,
  remediation: string,
): Effect.Effect<ServiceConfig, GlobalAppError> =>
  Schema.decodeUnknownEffect(Schema.toType(ServiceConfig))(value).pipe(
    mapFailures((cause) => loaderError(message, remediation, cause)),
  );

export const defaultGlobalServiceModuleLoader: GlobalServiceModuleLoader = {
  load: Effect.fn("GlobalServiceLoader.load")(function* (entry) {
    const moduleSpecifier = entry.contribution.module?.trim();
    if (moduleSpecifier === undefined || moduleSpecifier === "") {
      return yield* Effect.fail(
        loaderError(
          `Global service ${entry.contribution.id} from plugin ${entry.plugin} does not declare a module.`,
          `Update plugin ${entry.plugin} to declare a module for global service ${entry.contribution.id}, or uninstall the plugin.`,
        ),
      );
    }

    const loadedModule: unknown = yield* Effect.tryPromise({
      try: () => importAuthorModule(moduleSpecifier),
      catch: (cause) =>
        loaderError(
          `Unable to load global service ${entry.contribution.id} module ${moduleSpecifier}.`,
          `Verify plugin ${entry.plugin} declares a resolvable module for global service ${entry.contribution.id}.`,
          cause,
        ),
    });

    const exported = (loadedModule as { readonly default?: unknown }).default;
    if (!Effect.isEffect(exported)) {
      return yield* Effect.fail(
        loaderError(
          `Global service ${entry.contribution.id} module ${moduleSpecifier} must default-export an Effect.`,
          `Update plugin ${entry.plugin} so the global service module default export yields a ServiceConfig.`,
        ),
      );
    }

    const value = yield* (exported as Effect.Effect<unknown, unknown>).pipe(
      mapFailures((cause) =>
        loaderError(
          `Global service ${entry.contribution.id} module ${moduleSpecifier} failed.`,
          `Fix plugin ${entry.plugin}'s global service module or uninstall the plugin.`,
          cause,
        ),
      ),
    );
    return yield* decodeServiceConfig(
      value,
      `Global service ${entry.contribution.id} module ${moduleSpecifier} did not return a valid ServiceConfig.`,
      `Update plugin ${entry.plugin} so global service ${entry.contribution.id} returns a valid ServiceConfig.`,
    );
  }),
};

export const makeBundledFirstGlobalServiceLoader = (
  deps: BundledGlobalServiceLoaderDeps,
): GlobalServiceModuleLoader => {
  const modules = deps.modules;
  const fallback = deps.fallback ?? defaultGlobalServiceModuleLoader;

  return {
    load: (entry: PendingGlobalServiceContribution) => {
      const descriptor = modules.find((plugin) => plugin.name === entry.plugin);
      if (descriptor === undefined) return fallback.load(entry);

      const effect = descriptor.globalServices?.get(entry.contribution.id);
      if (effect === undefined) {
        return Effect.fail(
          loaderError(
            `Bundled plugin ${entry.plugin} does not export a static global service for ${entry.contribution.id}.`,
            `Ensure ${entry.plugin} exports a \`globalServices\` map entry for ${entry.contribution.id} and regenerate the BUNDLED_PLUGIN_MODULES descriptor table.`,
          ),
        );
      }

      return effect.pipe(
        mapFailures((cause) =>
          loaderError(
            `Bundled global service ${entry.contribution.id} from plugin ${entry.plugin} failed.`,
            `Fix the global service module in ${entry.plugin}.`,
            cause,
          ),
        ),
        Effect.flatMap((value) =>
          decodeServiceConfig(
            value,
            `Bundled global service ${entry.contribution.id} from plugin ${entry.plugin} did not return a valid ServiceConfig.`,
            `Update ${entry.plugin} so global service ${entry.contribution.id} returns a valid ServiceConfig.`,
          ),
        ),
      );
    },
  };
};

/** Production loader: static bundled plugin descriptors + dynamic-import fallback. */
export const bundledFirstGlobalServiceLoader: GlobalServiceModuleLoader = {
  load: (entry) => makeBundledFirstGlobalServiceLoader({ modules: bundledPluginModules() }).load(entry),
};
