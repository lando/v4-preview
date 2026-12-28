import { expect, test } from "bun:test";
import { PortablePath } from "@lando/sdk/schema";
import type { ServiceFeatureDefinition, ServiceType, ServiceTypeResolution } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

import { landoAppMountFeature } from "../src/features/app-mount.ts";
import { serviceTypeResolve } from "../src/services/_feature-helpers.ts";
import { makeLanguageRuntime } from "../src/services/_language-runtime.ts";
import { goServiceFeature, makeGoServiceType } from "../src/services/go.ts";
import { python312ServiceType, pythonServiceFeature } from "../src/services/python.ts";
import { pythonServiceLaunchers } from "../src/services/python-local-launcher.ts";
import { ruby33ServiceType, rubyServiceFeature } from "../src/services/ruby.ts";
import { rubyServiceLaunchers } from "../src/services/ruby-local-launcher.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { recordFeatureContext } from "./support/record-feature-context.ts";

const fixtures = [
  {
    language: "go",
    displayName: "Go",
    version: "1.26",
    artifact: "golang:1.26",
    serviceType: makeGoServiceType("1.26"),
    serviceFeature: goServiceFeature,
    baseEnv: { GOPATH: "/go", GOCACHE: "/root/.cache/go-build", CGO_ENABLED: "0" },
    excludes: [],
    includeWebroot: false,
    hasFrameworks: false,
    resolution: {
      base: "lando",
      normalizedConfig: { type: "go:1.26" },
      features: [
        {
          id: "service-lando.go",
          config: { version: "1.26", port: 8080 },
        },
        { id: "lando.env", config: {} },
        { id: "lando.app-mount", config: { target: "/app", excludes: [] } },
      ],
    },
    mounts: [
      [
        "setAppMount",
        {
          source: "/srv/apps/myapp",
          target: "/app",
          readOnly: false,
          excludes: [],
          includes: [],
        },
      ],
    ],
  },
  {
    language: "python",
    displayName: "Python",
    version: "3.12",
    artifact: "python:3.12-slim",
    serviceType: python312ServiceType,
    serviceFeature: pythonServiceFeature,
    baseEnv: { PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1" },
    excludes: ["__pycache__", ".venv"],
    includeWebroot: false,
    hasFrameworks: true,
    resolution: {
      base: "lando",
      normalizedConfig: { type: "python:3.12" },
      features: [
        {
          id: "service-lando.python",
          config: { framework: "none", version: "3.12", port: 8000 },
        },
        { id: "lando.env", config: {} },
        {
          id: "lando.app-mount",
          config: { target: "/app", excludes: ["__pycache__", ".venv"] },
        },
      ],
      launchers: pythonServiceLaunchers,
    },
    mounts: [
      [
        "setAppMount",
        {
          source: "/srv/apps/myapp",
          target: "/app",
          readOnly: false,
          excludes: ["__pycache__", ".venv"],
          includes: [],
        },
      ],
    ],
  },
  {
    language: "ruby",
    displayName: "Ruby",
    version: "3.3",
    artifact: "ruby:3.3-slim",
    serviceType: ruby33ServiceType,
    serviceFeature: rubyServiceFeature,
    baseEnv: { BUNDLE_PATH: "vendor/bundle" },
    excludes: [".bundle", "vendor/bundle"],
    includeWebroot: true,
    hasFrameworks: true,
    resolution: {
      base: "lando",
      normalizedConfig: { type: "ruby:3.3" },
      features: [
        {
          id: "service-lando.ruby",
          config: { framework: "none", version: "3.3", port: 3000, webroot: "/app" },
        },
        { id: "lando.env", config: { webroot: "/app" } },
        { id: "lando.app-mount", config: { target: "/app", excludes: [".bundle", "vendor/bundle"] } },
      ],
      launchers: rubyServiceLaunchers,
    },
    mounts: [
      [
        "setAppMount",
        {
          source: "/srv/apps/myapp",
          target: "/app",
          readOnly: false,
          excludes: [".bundle", "vendor/bundle"],
          includes: [],
        },
      ],
    ],
  },
] as const;

const FeatureConfig = Schema.Struct({
  framework: Schema.optionalKey(Schema.Literal("none")),
  version: Schema.String,
  port: Schema.Number,
  webroot: Schema.optionalKey(Schema.String),
});

const inputFor = (serviceType: ServiceType) => ({
  appName: "myapp",
  name: "web",
  service: { type: serviceType.id },
  appRoot: "/srv/apps/myapp",
  metadata: { resolvedAt: "2026-05-18T08:00:00Z", source: "/srv/apps/myapp/.lando.yml", runtime: 4 as const },
});

const mountIntents = (
  feature: ServiceFeatureDefinition,
  resolution: ServiceTypeResolution,
): readonly (readonly unknown[])[] => {
  const { ctx, calls } = recordFeatureContext({
    serviceType: resolution.normalizedConfig.type ?? "",
    normalizedConfig: resolution.normalizedConfig,
    config: resolution.features[0]?.config ?? {},
  });
  Effect.runSync(feature.apply(ctx));
  const mountConfig = resolution.features.find((ref) => ref.id === "lando.app-mount")?.config;
  if (mountConfig === undefined) throw new Error("Missing app-mount feature config");
  Effect.runSync(landoAppMountFeature.apply({ ...ctx, config: mountConfig }));
  return calls.filter(([method]) => method === "setAppMount" || method === "addMount");
};

for (const fixture of fixtures) {
  const defaultPreset = {
    daemon: fixture.displayName,
    variables: ["PORT"] as const,
    port: fixture.resolution.features[0].config.port,
    webroot: "/app",
    env: new Map<string, string>(),
  };
  const baseSpec = {
    language: fixture.language,
    displayName: fixture.displayName,
    versions: [fixture.version] as readonly string[],
    artifacts: { [fixture.version]: fixture.artifact },
    artifactFor: () => fixture.artifact,
    baseEnv: fixture.baseEnv,
    mountExcludes: fixture.excludes,
    includeWebrootInFeatureConfig: fixture.includeWebroot,
    extensionKey: `lando-service-${fixture.language}`,
    featureId: `service-lando.${fixture.language}`,
    priority: 600,
    featureSchema: FeatureConfig,
    applyFallback: `service-lando.${fixture.language} failed to apply`,
    resolveFallback: (version: string) => `Failed to resolve ${fixture.language}:${version}`,
    ...("launchers" in fixture.resolution ? { launchers: fixture.resolution.launchers } : {}),
  };
  const factory = fixture.hasFrameworks
    ? makeLanguageRuntime<string, "none">({
        ...baseSpec,
        frameworks: ["none"] as const,
        presets: { none: defaultPreset },
        configFor: (ctx) => Schema.decodeUnknownSync(FeatureConfig)(ctx.config),
      })
    : makeLanguageRuntime<string, never>({
        ...baseSpec,
        frameworks: [] as const,
        presets: {},
        defaultPreset,
        configFor: (ctx) => {
          const { version, port, webroot } = Schema.decodeUnknownSync(FeatureConfig)(ctx.config);
          return webroot === undefined ? { version, port } : { version, port, webroot };
        },
      });

  for (const [source, serviceType, feature] of [
    ["module", fixture.serviceType, fixture.serviceFeature],
    ["factory", factory.makeServiceType(fixture.version), factory.serviceFeature],
  ] as const) {
    test(`${fixture.language} ${source} resolution declares app-mount feature defaults`, () => {
      // Given
      const input = inputFor(serviceType);
      // When
      const resolution = Effect.runSync(serviceType.resolve(input));
      // Then
      expect(resolution).toEqual(fixture.resolution);
      expect(JSON.stringify(resolution)).toBe(JSON.stringify(fixture.resolution));
    });

    test(`${fixture.language} ${source} app-mount feature owns the mount intent`, () => {
      // Given
      const resolution = Effect.runSync(serviceType.resolve(inputFor(serviceType)));
      // When
      const mounts = mountIntents(feature, resolution);
      // Then
      expect(mounts).toEqual(fixture.mounts);
      expect(JSON.stringify(mounts)).toBe(JSON.stringify(fixture.mounts));
    });

    test(`${fixture.language} ${source} idle default runs without a shell`, async () => {
      // Given
      const input = inputFor(serviceType);
      // When
      const plan = await composeServicePlan({
        serviceType,
        service: input.service,
        appRoot: input.appRoot,
        metadata: input.metadata,
      });
      // Then
      expect(plan.command).toEqual(["tail", "-f", "/dev/null"]);
      expect(plan.entrypoint).toEqual([]);
      expect(plan.listenerAuthority).toMatchObject({ owner: "application", keepAlive: true });
    });

    test(`${fixture.language} ${source} intermediate composition projects webroot only when enabled`, async () => {
      // Given: an authored webroot on each shared-runtime consumer.
      const input = inputFor(serviceType);
      const service = { ...input.service, webroot: PortablePath.make("frontend/public") };
      // When: the real service features compose the plan.
      const plan = await composeServicePlan({
        serviceType,
        service,
        appRoot: input.appRoot,
        metadata: input.metadata,
      });
      // Then: only webroot-enabled consumers project it into env and extension metadata.
      const expected = fixture.includeWebroot ? { webroot: "/app/frontend/public" } : {};
      expect(plan.environment.LANDO_WEBROOT).toBe(expected.webroot);
      expect(plan.extensions[`lando-service-${fixture.language}`]).toEqual({
        ...fixture.resolution.features[0].config,
        ...expected,
      });
    });

    test(`${fixture.language} ${source} preserves authored process fields over keep-alive`, async () => {
      // Given
      const input = inputFor(serviceType);
      const command = ["run-app", "--foreground"];
      const entrypoint = ["/usr/local/bin/boot-app"];
      // When
      const plan = await composeServicePlan({
        serviceType,
        service: { ...input.service, command, entrypoint, working_dir: PortablePath.make("/workspace") },
        appRoot: input.appRoot,
        metadata: input.metadata,
      });
      // Then
      expect(plan.command).toEqual(command);
      expect(plan.listenerAuthority).not.toHaveProperty("keepAlive");
      expect(plan.entrypoint).toEqual(entrypoint);
      expect(String(plan.workingDirectory)).toBe("/workspace");
    });
  }

  test(`${fixture.language} factory preserves version fallback and error remediation`, () => {
    // Given
    const version = fixture.version;
    // When / Then
    expect(factory.validateVersion(undefined, version)).toBe(version);
    expect(factory.validateVersion("other:1", version)).toBe(version);
    expect(() => factory.validateVersion(`${fixture.language}:bad`, version)).toThrow(
      `Unsupported ${fixture.displayName} version "bad".`,
    );
    expect(factory.validateFramework(undefined)).toBe(fixture.hasFrameworks ? "none" : undefined);
    const expectedFrameworkMessage = fixture.hasFrameworks
      ? `Unsupported ${fixture.displayName} framework "bad".`
      : `${fixture.displayName} has no framework presets (got "bad").`;
    const expectedFrameworkSuggestion = fixture.hasFrameworks
      ? "Set framework to one of: none (got bad)."
      : `Remove framework: from this ${fixture.displayName} service.`;
    expect(() => factory.validateFramework("bad")).toThrow(expectedFrameworkMessage);
    const invalidVersion = Effect.runSync(
      Effect.result(
        serviceTypeResolve(fixture.language, "fallback", () =>
          factory.validateVersion(`${fixture.language}:bad`, version),
        ),
      ),
    );
    expect(invalidVersion._tag).toBe("Failure");
    if (invalidVersion._tag === "Failure")
      expect(invalidVersion.failure.issues).toEqual([
        {
          path: ["type"],
          message: `Unsupported ${fixture.displayName} version "bad".`,
          suggestion: `Set type to one of: ${fixture.language}:${version} (got ${fixture.language}:bad).`,
        },
      ]);
    const invalidFramework = Effect.runSync(
      Effect.result(serviceTypeResolve(fixture.language, "fallback", () => factory.validateFramework("bad"))),
    );
    expect(invalidFramework._tag).toBe("Failure");
    if (invalidFramework._tag === "Failure")
      expect(invalidFramework.failure.issues).toEqual([
        {
          path: ["framework"],
          message: expectedFrameworkMessage,
          suggestion: expectedFrameworkSuggestion,
        },
      ]);
  });
}
