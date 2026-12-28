import type {
  ServiceFeatureContext,
  ServiceFeatureDefinition,
  ServiceLaunchers,
  ServiceType,
} from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { LANGUAGE_EXTRA_ARGS_REMEDIATION } from "./_extra-args.ts";
import {
  ServiceConfigIssue,
  addEnvRecord,
  rootIdentity,
  serviceFeatureApply,
  serviceFeatureValidateEffective,
  serviceTypeResolve,
} from "./_feature-helpers.ts";
import {
  type ListenerContract,
  applicationAuthority,
  assertListenerConfig,
  plannedPort,
  servicePortEndpoints,
} from "./_port-helpers.ts";
import { applyAuthoredProcessFields, applyRuntimeProcess } from "./_process-helpers.ts";
import { resolveWebroot } from "./_webroot.ts";

export interface LanguageFrameworkPreset extends ListenerContract {
  readonly variables: readonly [string, ...string[]];
  readonly env?: ReadonlyMap<string, string>;
  readonly webroot?: string;
}

interface LanguageFeatureConfig<V extends string, F extends string> {
  readonly framework?: F;
  readonly version: V;
  readonly port: number;
  readonly webroot?: string;
}

interface LanguageRuntimeSpec<V extends string, F extends string = never> {
  readonly language: string;
  readonly displayName: string;
  readonly versions: readonly V[];
  readonly artifacts: Readonly<Record<string, string>>;
  readonly artifactFor: (version: V) => string;
  readonly frameworks: readonly F[];
  readonly presets: Readonly<Record<F, LanguageFrameworkPreset>>;
  readonly defaultPreset?: LanguageFrameworkPreset;
  readonly noFrameworkRemediation?: string;
  readonly baseEnv: Readonly<Record<string, string>>;
  readonly mountExcludes: readonly string[];
  readonly includeWebrootInFeatureConfig: boolean;
  readonly extensionKey: string;
  readonly featureId: string;
  readonly priority: number;
  readonly featureSchema: Schema.Codec<unknown>;
  readonly configFor: (ctx: {
    readonly config: Readonly<Record<string, unknown>>;
  }) => LanguageFeatureConfig<V, F>;
  readonly applyFallback: string;
  readonly resolveFallback: (version: V) => string;
  readonly launchers?: ServiceLaunchers;
}

export const APP_MOUNT_TARGET = "/app";
const DEFAULT_KEEP_ALIVE = ["tail", "-f", "/dev/null"] as const;

export const makeLanguageRuntime = <V extends string, F extends string = never>(
  spec: LanguageRuntimeSpec<V, F>,
) => {
  const hasFrameworks = spec.frameworks.length > 0;
  const presetFor = (framework: F | undefined): LanguageFrameworkPreset => {
    if (framework !== undefined) return spec.presets[framework];
    if (spec.defaultPreset !== undefined) return spec.defaultPreset;
    throw new Error(`${spec.displayName} language runtime requires defaultPreset when frameworks is empty.`);
  };
  const frameworkFor = (raw: string | undefined): F | undefined =>
    hasFrameworks ? spec.frameworks.find((candidate) => candidate === (raw ?? "none")) : undefined;
  const validateFramework = (raw: string | undefined): F | undefined => {
    if (!hasFrameworks) {
      if (raw === undefined) return undefined;
      throw new ServiceConfigIssue(
        ["framework"],
        `${spec.displayName} has no framework presets (got "${raw}").`,
        spec.noFrameworkRemediation ?? `Remove framework: from this ${spec.displayName} service.`,
      );
    }
    const framework = frameworkFor(raw);
    if (framework !== undefined) return framework;
    throw new ServiceConfigIssue(
      ["framework"],
      `Unsupported ${spec.displayName} framework "${raw}".`,
      `Set framework to one of: ${spec.frameworks.join(", ")} (got ${raw}).`,
    );
  };
  const validateVersion = (declaredType: string | undefined, fallback: V): V => {
    const prefix = `${spec.language}:`;
    if (declaredType === undefined || !declaredType.startsWith(prefix)) return fallback;
    const requested = declaredType.slice(prefix.length);
    const version = spec.versions.find((candidate) => candidate === requested);
    if (version !== undefined) return version;
    throw new ServiceConfigIssue(
      ["type"],
      `Unsupported ${spec.displayName} version "${requested}".`,
      `Set type to one of: ${spec.versions.map((v) => `${prefix}${v}`).join(", ")} (got ${prefix}${requested}).`,
    );
  };

  const applyFeature = (ctx: ServiceFeatureContext): void => {
    const service = ctx.normalizedConfig;
    const { framework, version, port, webroot } = spec.configFor(ctx);
    const preset = presetFor(framework);
    ctx.setArtifact({ kind: "ref", ref: service.image ?? spec.artifactFor(version) });
    const env = { ...spec.baseEnv, ...preset.hostDefaults };
    for (const [key, value] of preset.env ?? []) env[key] = value;
    for (const variable of preset.variables) env[variable] = String(port);
    addEnvRecord(ctx, env);
    const keepAlive = applyRuntimeProcess(ctx, DEFAULT_KEEP_ALIVE);
    ctx.setListenerAuthority(applicationAuthority(preset, port, keepAlive));
    applyAuthoredProcessFields(ctx, ["user", "entrypoint"]);
    ctx.addExtension(spec.extensionKey, {
      ...(framework === undefined ? {} : { framework }),
      version,
      port,
      ...(service.appMount === false || webroot === undefined ? {} : { webroot }),
    });
  };

  const serviceFeature: ServiceFeatureDefinition = {
    id: spec.featureId,
    schema: spec.featureSchema,
    priority: spec.priority,
    validateEffective: serviceFeatureValidateEffective(spec.featureId, (ctx) => {
      const { framework, port, webroot } = spec.configFor(ctx);
      assertListenerConfig(ctx.normalizedConfig, { ...presetFor(framework), port });
      const handlesWebroot =
        spec.includeWebrootInFeatureConfig &&
        ctx.normalizedConfig.appMount !== false &&
        webroot !== undefined;
      return {
        handledServiceFields: [
          ...(hasFrameworks ? (["framework"] as const) : []),
          ...(handlesWebroot ? (["webroot"] as const) : []),
        ],
      };
    }),
    declareEndpoints: (ctx) =>
      Effect.sync(() => {
        const { port } = spec.configFor(ctx);
        return servicePortEndpoints(ctx, { port, protocol: "http" });
      }),
    apply: serviceFeatureApply(spec.featureId, spec.applyFallback, applyFeature),
  };

  const makeServiceType = (version: V): ServiceType => ({
    id: `${spec.language}:${version}`,
    name: `${spec.language}:${version}`,
    base: "lando",
    extraArgsRemediation: LANGUAGE_EXTRA_ARGS_REMEDIATION,
    plannedPort: (service) => {
      if (!hasFrameworks) {
        return service.framework === undefined ? plannedPort(service, presetFor(undefined)) : undefined;
      }
      const framework = frameworkFor(service.framework);
      return framework === undefined ? undefined : plannedPort(service, presetFor(framework));
    },
    versions: spec.versions,
    artifacts: spec.artifacts,
    identity: rootIdentity(),
    schema: Schema.Unknown,
    resolve: (input) =>
      serviceTypeResolve(`${spec.language}:${version}`, spec.resolveFallback(version), () => {
        const resolvedVersion = validateVersion(input.service.type, version);
        const framework = validateFramework(input.service.framework);
        const preset = presetFor(framework);
        const endpointPort = plannedPort(input.service, preset);
        const webroot =
          spec.includeWebrootInFeatureConfig && input.service.appMount !== false
            ? {
                webroot: resolveWebroot(
                  spec.displayName,
                  input.service.webroot ?? preset.webroot,
                  input.service.appMount,
                ),
              }
            : {};
        return {
          base: "lando" as const,
          normalizedConfig: { ...input.service, type: `${spec.language}:${resolvedVersion}` },
          features: [
            {
              id: spec.featureId,
              config: {
                ...(framework === undefined ? {} : { framework }),
                version: resolvedVersion,
                port: endpointPort,
                ...webroot,
              },
            },
            { id: "lando.env", config: webroot },
            {
              id: "lando.app-mount",
              config: {
                target: APP_MOUNT_TARGET,
                excludes: spec.mountExcludes,
              },
            },
          ],
          ...(spec.launchers === undefined ? {} : { launchers: spec.launchers }),
        };
      }),
  });

  return { validateVersion, validateFramework, applyFeature, serviceFeature, makeServiceType };
};
