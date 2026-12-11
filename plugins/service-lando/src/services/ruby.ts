import type { ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { Schema } from "effect";

import { type LanguageFrameworkPreset, makeLanguageRuntime } from "./_language-runtime.ts";
import { rubyServiceLaunchers } from "./ruby-local-launcher.ts";

export const SUPPORTED_RUBY_VERSIONS = ["3.3"] as const;
export type SupportedRubyVersion = (typeof SUPPORTED_RUBY_VERSIONS)[number];
const RUBY_ARTIFACTS = Object.fromEntries(
  SUPPORTED_RUBY_VERSIONS.map((version) => [version, `ruby:${version}-slim`]),
);

export const SUPPORTED_RUBY_FRAMEWORKS = ["rails", "sinatra", "none"] as const;
export type SupportedRubyFramework = (typeof SUPPORTED_RUBY_FRAMEWORKS)[number];

export const RUBY_FEATURE_ID = "service-lando.ruby" as const;
export const RUBY_FEATURE_PRIORITY = 600;

export const FRAMEWORK_PRESETS: Readonly<Record<SupportedRubyFramework, LanguageFrameworkPreset>> = {
  rails: {
    port: 3000,
    daemon: "Rails",
    variables: ["PORT"],
    hostDefaults: { BINDING: "0.0.0.0" },
    when: "framework: rails",
    webroot: "public",
    env: new Map([["RAILS_LOG_TO_STDOUT", "true"]]),
  },
  sinatra: {
    port: 4567,
    daemon: "Sinatra",
    variables: ["PORT"],
    when: "framework: sinatra",
    webroot: ".",
  },
  none: {
    port: 3000,
    daemon: "Ruby",
    variables: ["PORT"],
    when: "framework omitted or none",
    webroot: ".",
    env: new Map(),
  },
};
export const RUBY_LISTENERS = FRAMEWORK_PRESETS;

const RubyFeatureConfigSchema = Schema.Struct({
  framework: Schema.Literals([...SUPPORTED_RUBY_FRAMEWORKS]),
  version: Schema.Literals([...SUPPORTED_RUBY_VERSIONS]),
  port: Schema.Number,
  webroot: Schema.optionalKey(Schema.String),
});
type RubyFeatureConfig = typeof RubyFeatureConfigSchema.Type;
const configFor = (ctx: { readonly config: Readonly<Record<string, unknown>> }): RubyFeatureConfig =>
  ctx.config as RubyFeatureConfig;

const runtime = makeLanguageRuntime({
  language: "ruby",
  displayName: "Ruby",
  versions: SUPPORTED_RUBY_VERSIONS,
  artifacts: RUBY_ARTIFACTS,
  artifactFor: (version) => `ruby:${version}-slim`,
  frameworks: SUPPORTED_RUBY_FRAMEWORKS,
  presets: FRAMEWORK_PRESETS,
  baseEnv: { BUNDLE_PATH: "vendor/bundle" },
  mountExcludes: [".bundle", "vendor/bundle"],
  includeWebrootInFeatureConfig: true,
  extensionKey: "lando-service-ruby",
  featureId: RUBY_FEATURE_ID,
  priority: RUBY_FEATURE_PRIORITY,
  featureSchema: RubyFeatureConfigSchema,
  configFor,
  applyFallback: "service-lando.ruby failed to apply",
  resolveFallback: (version) => `Failed to resolve ruby:${version}`,
  launchers: rubyServiceLaunchers,
});

export const rubyServiceFeature: ServiceFeatureDefinition = runtime.serviceFeature;
export const makeRubyServiceType = runtime.makeServiceType;
export const ruby33ServiceType: ServiceType = makeRubyServiceType("3.3");
