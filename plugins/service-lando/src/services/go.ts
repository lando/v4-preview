import type { ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { Schema } from "effect";

import { makeLanguageRuntime } from "./_language-runtime.ts";
import type { ListenerContract } from "./_port-helpers.ts";

export const SUPPORTED_GO_VERSIONS = ["1.22", "1.23"] as const;
export type SupportedGoVersion = (typeof SUPPORTED_GO_VERSIONS)[number];
const GO_ARTIFACTS = Object.fromEntries(
  SUPPORTED_GO_VERSIONS.map((version) => [version, `golang:${version}`]),
);

export const SUPPORTED_GO_FRAMEWORKS = [] as const;

export const GO_FEATURE_ID = "service-lando.go" as const;
export const GO_FEATURE_PRIORITY = 600;
export const DEFAULT_PORT = 8080;
export const GO_LISTENER = {
  port: DEFAULT_PORT,
  daemon: "Go",
  when: "All Go services",
  variables: ["PORT"],
} as const satisfies ListenerContract;

const GoFeatureConfigSchema = Schema.Struct({
  version: Schema.Literals([...SUPPORTED_GO_VERSIONS]),
  port: Schema.Number,
});
type GoFeatureConfig = typeof GoFeatureConfigSchema.Type;
const configFor = (ctx: { readonly config: Readonly<Record<string, unknown>> }): GoFeatureConfig =>
  ctx.config as GoFeatureConfig;

const runtime = makeLanguageRuntime({
  language: "go",
  displayName: "Go",
  versions: SUPPORTED_GO_VERSIONS,
  artifacts: GO_ARTIFACTS,
  artifactFor: (version) => `golang:${version}`,
  frameworks: SUPPORTED_GO_FRAMEWORKS,
  presets: {},
  defaultPreset: GO_LISTENER,
  noFrameworkRemediation:
    "Remove framework:. Lando already sets PORT for every Go service; configure port: and command: directly.",
  baseEnv: { GOPATH: "/go", GOCACHE: "/root/.cache/go-build", CGO_ENABLED: "0" },
  mountExcludes: [],
  includeWebrootInFeatureConfig: false,
  extensionKey: "lando-service-go",
  featureId: GO_FEATURE_ID,
  priority: GO_FEATURE_PRIORITY,
  featureSchema: GoFeatureConfigSchema,
  configFor,
  applyFallback: "service-lando.go failed to apply",
  resolveFallback: (version) => `Failed to resolve go:${version}`,
});

export const goServiceFeature: ServiceFeatureDefinition = runtime.serviceFeature;
const makeGoServiceType = runtime.makeServiceType;
export const go122ServiceType: ServiceType = makeGoServiceType("1.22");
export const go123ServiceType: ServiceType = makeGoServiceType("1.23");
