import { describe, expect, test } from "bun:test";
import { AppFeatureMutationConflictError } from "@lando/sdk/errors";
import { ServiceConfig } from "@lando/sdk/schema";
import type {
  AppFeatureContext,
  AppFeatureServiceMutators,
  AppFeatureServiceView,
} from "@lando/sdk/services";
import { Cause, Effect, Exit, Option, Schema } from "effect";
import { mailpitWireFeature } from "../src/app-features/mailpit.ts";
import { PHP_FEATURE_ID } from "../src/services/php.ts";
import { PHP_RUNTIME_POLICY_KEY } from "../src/services/php-runtime-policy.ts";
import { phpResolution } from "./support/php-resolution.ts";

const view = (serviceName: string, input: Readonly<Record<string, unknown>>): AppFeatureServiceView => {
  const normalizedConfig = Schema.decodeUnknownSync(ServiceConfig)(input);
  const serviceType = normalizedConfig.type ?? "php:8.3";
  return {
    serviceName,
    serviceType,
    normalizedConfig,
    base: "lando",
    primary: false,
    featureIds: serviceType.startsWith("php:") ? [PHP_FEATURE_ID] : [],
    resolutionMetadata: serviceType.startsWith("php:") ? phpResolution(normalizedConfig).metadata : undefined,
  };
};

const applyWire = async (selected: ReadonlyArray<AppFeatureServiceView>) => {
  const mutations: string[] = [];
  const mutatorsFor = (service: AppFeatureServiceView): AppFeatureServiceMutators => {
    const record = () => {
      mutations.push(service.serviceName);
    };
    return {
      service,
      addEnv: record,
      addDependency: record,
      addBuildStep: record,
      addExtension: record,
      addMount: record,
      setAppMount: record,
      addStorage: record,
      addHostAlias: record,
      setHealthcheck: record,
      setReadiness: record,
      setCerts: record,
      setEntrypoint: record,
      setCommand: record,
      setInit: record,
      setArtifact: record,
      setUser: record,
      setWorkingDirectory: record,
      setDocumentRoot: record,
    };
  };
  const context: AppFeatureContext = {
    featureId: mailpitWireFeature.id,
    appName: "php-ownership",
    appRoot: "/srv/apps/php-ownership",
    config: {},
    selected,
    forEachMutable: (mutate) => {
      for (const service of selected) mutate(mutatorsFor(service));
    },
    select: (name) => {
      const service = selected.find((candidate) => candidate.serviceName === name);
      return service === undefined ? undefined : mutatorsFor(service);
    },
    addClonedService: () => undefined,
  };
  const result = await Effect.runPromiseExit(mailpitWireFeature.apply(context));
  return { result, mutations };
};

describe("Mailpit sender policy", () => {
  test.each([undefined, {}, { [PHP_RUNTIME_POLICY_KEY]: { artifactSource: "private-secret-payload" } }])(
    "refuses missing/malformed selected policy before wiring %j",
    async (resolutionMetadata) => {
      // Given
      const selected = [
        view("mail", { type: "mailpit" }),
        view("stock", { type: "php:8.3" }),
        { ...view("web", { type: "php:8.3" }), resolutionMetadata },
      ];
      // When
      const { result, mutations } = await applyWire(selected);
      // Then
      expect(Exit.isFailure(result)).toBe(true);
      if (Exit.isFailure(result)) {
        const error = Option.getOrUndefined(Cause.findErrorOption(result.cause));
        expect(error).toBeInstanceOf(AppFeatureMutationConflictError);
        expect(error).toMatchObject({ service: "web", field: "resolutionMetadata" });
        expect(JSON.stringify(error)).not.toContain("private-secret-payload");
        expect(error).not.toHaveProperty("cause");
        expect(error).not.toHaveProperty("existing");
        expect(error).not.toHaveProperty("incoming");
      }
      expect(mutations).toEqual([]);
    },
  );
});
