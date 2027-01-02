import { describe, expect, test } from "bun:test";
import { MailpitMsmtpBaseFamilyError } from "@lando/sdk/errors";
import { ServiceConfig } from "@lando/sdk/schema";
import type {
  AppFeatureContext,
  AppFeatureServiceMutators,
  AppFeatureServiceView,
  ServiceBuildStepIntent,
} from "@lando/sdk/services";
import { Cause, Effect, Option, Schema } from "effect";

import { mailpitWireFeature } from "../src/app-features/mailpit.ts";
import { PHP_FEATURE_ID } from "../src/services/php.ts";
import { phpResolution } from "./support/php-resolution.ts";

const unsupported = (name: string) => () => {
  throw new Error(`unexpected mutator ${name}`);
};

const view = (
  serviceName: string,
  serviceType: string,
  config: Record<string, unknown>,
  featureIds: ReadonlyArray<string> = [],
): AppFeatureServiceView => {
  const normalizedConfig = Schema.decodeUnknownSync(ServiceConfig)(config);
  return {
    serviceName,
    serviceType,
    base: "lando",
    primary: false,
    featureIds,
    normalizedConfig,
    resolutionMetadata: featureIds.includes(PHP_FEATURE_ID)
      ? phpResolution(normalizedConfig).metadata
      : undefined,
  };
};

const applyWire = (views: ReadonlyArray<AppFeatureServiceView>) => {
  const steps: ServiceBuildStepIntent[] = [];
  const mutatorsFor = (target: AppFeatureServiceView): AppFeatureServiceMutators => ({
    service: target,
    addEnv: () => {},
    addDependency: () => {},
    addBuildStep: (step: ServiceBuildStepIntent) => {
      steps.push(step);
    },
    addMount: unsupported("addMount"),
    setAppMount: unsupported("setAppMount"),
    addStorage: unsupported("addStorage"),
    addHostAlias: unsupported("addHostAlias"),
    setHealthcheck: unsupported("setHealthcheck"),
    setReadiness: unsupported("setReadiness"),
    setCerts: unsupported("setCerts"),
    setEntrypoint: unsupported("setEntrypoint"),
    setCommand: unsupported("setCommand"),
    setInit: unsupported("setInit"),
    setArtifact: unsupported("setArtifact"),
    setUser: unsupported("setUser"),
    setWorkingDirectory: unsupported("setWorkingDirectory"),
    setDocumentRoot: unsupported("setDocumentRoot"),
  });

  const context: AppFeatureContext = {
    featureId: mailpitWireFeature.id,
    appName: "mail-demo",
    appRoot: "/srv/apps/mail-demo",
    config: {},
    selected: views,
    forEachMutable: (mutate) => {
      for (const target of views) mutate(mutatorsFor(target));
    },
    select: (name) => {
      const target = views.find((candidate) => candidate.serviceName === name);
      return target === undefined ? undefined : mutatorsFor(target);
    },
    addClonedService: () => undefined,
  };

  return Effect.runPromiseExit(mailpitWireFeature.apply(context)).then((result) => ({ result, steps }));
};

describe("Mailpit msmtp base family", () => {
  test("refuses an unprovable custom PHP image with a tagged base-family error", async () => {
    // Given
    const views = [
      view("mail", "mailpit", { type: "mailpit" }),
      view("web", "php:8.3", { type: "php:8.3", image: "my-registry.example/php:8.3" }, [PHP_FEATURE_ID]),
    ];
    // When
    const { result } = await applyWire(views);
    // Then
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") return;
    const error = Option.getOrUndefined(Cause.findErrorOption(result.cause));
    expect(error).toBeInstanceOf(MailpitMsmtpBaseFamilyError);
    if (!(error instanceof MailpitMsmtpBaseFamilyError)) return;
    expect(error._tag).toBe("MailpitMsmtpBaseFamilyError");
    expect(error.feature).toBe("service-lando.mailpit.wire");
    expect(error.remediation).toContain("debian-bookworm");
    expect(error.remediation).toContain("debian-bullseye");
    expect(error.remediation).toContain("debian-trixie");
    expect(error.remediation).toContain("mailFrom");
  });

  test("wires an explicit official bookworm PHP image with the bookworm pin", async () => {
    const views = [
      view("mail", "mailpit", { type: "mailpit" }),
      view("web", "php:8.3", { type: "php:8.3", image: "php:8.3-apache-bookworm" }, [PHP_FEATURE_ID]),
    ];
    const { result, steps } = await applyWire(views);
    expect(result._tag).toBe("Success");
    expect(steps).toHaveLength(1);
    expect(steps[0]?.buildKeyInputs).toMatchObject({
      msmtp: { family: "debian-bookworm", version: "1.8.23-1" },
    });
  });

  test("wires a stock PHP service with the trixie pin", async () => {
    // Given
    const views = [
      view("mail", "mailpit", { type: "mailpit" }),
      view("web", "php:8.3", { type: "php:8.3" }, [PHP_FEATURE_ID]),
    ];
    // When
    const { result, steps } = await applyWire(views);
    // Then
    expect(result._tag).toBe("Success");
    expect(steps).toHaveLength(1);
    expect(steps[0]?.buildKeyInputs).toMatchObject({ msmtp: { family: "debian-trixie" } });
  });
});
