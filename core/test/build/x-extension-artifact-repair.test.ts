import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { LandofileShape } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

import {
  type CompatibilityException,
  acceptCompatibilityExceptions,
  classifySchemaChange,
} from "../../../scripts/schema-compatibility/classifier.ts";
import { type JsonSchema, isJsonObject, jsonEquals } from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import sensitivityDelta from "./fixtures/x-extension-tooling-sensitivity.delta.json";
import { evolveHistoricalAppMountAcceleration } from "./x-extension-app-mount-acceleration-proof.ts";
import { evolveHistoricalBuildPrepare } from "./x-extension-build-prepare-proof.ts";
import { evolveHistoricalBuildSources } from "./x-extension-build-sources-proof.ts";
import { evolveHistoricalBuildSteps } from "./x-extension-build-steps-proof.ts";
import {
  CLOSED_EXTENSION_JUSTIFICATION,
  CONFIG_COMMANDS,
  EXTENSION_PATTERN,
  FIXTURE_PATH,
  NETWORK_SERVICE_CONFIGS,
  admitsDeclaredName,
  admitsExtensionKey,
  blankContextBody,
  loadNormalizedArtifact,
  parseCapturedExtension,
  repairClosedExtension,
  schemaAt,
  withIntentionalChangesSinceCapture,
} from "./x-extension-closed-record.ts";
import { evolveHistoricalComposeKnobValues } from "./x-extension-compose-knob-values-proof.ts";
import { configOutputLandofile } from "./x-extension-config-output.ts";
import { evolveHistoricalConsolePort } from "./x-extension-console-port-proof.ts";
import { evolveHistoricalContainerUser } from "./x-extension-container-user-proof.ts";
import { evolveHistoricalDotenv } from "./x-extension-dotenv-proof.ts";
import { evolveHistoricalEndpointKind } from "./x-extension-endpoint-kind-proof.ts";
import { evolveHistoricalEndpointMetadata } from "./x-extension-endpoint-metadata-proof.ts";
import { evolveHistoricalEnvironmentName } from "./x-extension-environment-name-proof.ts";
import {
  evolveHistoricalEnvironment,
  evolveHistoricalRouteMembers,
  evolveHistoricalRouteText,
} from "./x-extension-environment-proof.ts";
import { evolveHistoricalEventEphemeral } from "./x-extension-event-ephemeral-proof.ts";
import { evolveHistoricalExtraArgs } from "./x-extension-extra-args-proof.ts";
import { includeChecksumDelta } from "./x-extension-include-checksum-proof.ts";
import { includeWhenDelta } from "./x-extension-include-when-proof.ts";
import { evolveHistoricalIni } from "./x-extension-ini-proof.ts";
import { evolveHistoricalMountCreateHostPath } from "./x-extension-mount-create-host-path-proof.ts";
import { evolveHistoricalNativeInit } from "./x-extension-native-init-proof.ts";
import { evolveHistoricalNetworks } from "./x-extension-networks-proof.ts";
import { evolveHistoricalPackageCache } from "./x-extension-package-cache-proof.ts";
import {
  CURRENT_SERVICE_PORT,
  evolveHistoricalProbePort,
  evolveHistoricalServicePort,
} from "./x-extension-port-proof.ts";
import { evolveHistoricalPrimary, landofilePrimary } from "./x-extension-primary-proof.ts";
import { evolveHistoricalProjectUser } from "./x-extension-project-user-proof.ts";
import { assertProofEquals } from "./x-extension-proof-assertion.ts";
import { evolveHistoricalReadiness } from "./x-extension-readiness-proof.ts";
import { evolveHistoricalScheduleOverlap } from "./x-extension-schedule-overlap-proof.ts";
import { evolveHistoricalSchedule } from "./x-extension-schedule-proof.ts";
import { schemaDigest } from "./x-extension-schema-parity-edit.ts";
import { evolveSchemaParity, parityContext } from "./x-extension-schema-parity-proof.ts";
import { evolveHistoricalServiceCreds } from "./x-extension-service-creds-proof.ts";
import { SERVICE_KEY_PATTERN, evolveHistoricalServiceKeys } from "./x-extension-service-keys-proof.ts";
import { evolveHistoricalShorthand, shorthandDelta } from "./x-extension-shorthand-proof.ts";
import { evolveHistoricalSqliteTarget } from "./x-extension-sqlite-proof.ts";
import { evolveHistoricalSwarmReservations } from "./x-extension-swarm-reservations-proof.ts";
import { evolveHistoricalTimestamps, timestampsDelta } from "./x-extension-timestamps-proof.ts";
import { evolveHistoricalToolingPrompt } from "./x-extension-tooling-prompt-proof.ts";
import {
  evolveHistoricalToolingSensitivity,
  evolveHistoricalToolingShorthand,
  evolveHistoricalToolingWrapper,
} from "./x-extension-tooling-shorthand-proof.ts";
import { evolveHistoricalToolingVars } from "./x-extension-tooling-vars-proof.ts";
import { evolveHistoricalUploadDirs } from "./x-extension-upload-dirs-proof.ts";
import { evolveHistoricalWhenStopped } from "./x-extension-when-stopped-proof.ts";

const captured = parseCapturedExtension(await Bun.file(FIXTURE_PATH).json());
const capturedLandofile = withIntentionalChangesSinceCapture(captured.landofile);
const toolingDefaultsVarsUnionPath = "$.landofile.toolingDefaults.vars.additionalProperties.anyOf";

const requireObject = (value: unknown, label: string): JsonSchema => {
  if (!isJsonObject(value)) throw new Error(`${label} must be a JSON object`);
  return value;
};

const repairedLandofile = (): JsonSchema =>
  evolveHistoricalSqliteTarget(
    normalizeJsonSchema(requireObject(repairClosedExtension(capturedLandofile), "repaired landofile")),
  );

const historicalLandofile = (): JsonSchema =>
  evolveHistoricalSchedule(
    evolveHistoricalServiceCreds(
      evolveHistoricalComposeKnobValues(
        evolveHistoricalSwarmReservations(
          evolveHistoricalToolingVars(
            evolveHistoricalToolingWrapper(
              evolveHistoricalUploadDirs(
                evolveHistoricalConsolePort(
                  evolveHistoricalToolingSensitivity(
                    evolveHistoricalAppMountAcceleration(
                      evolveHistoricalToolingShorthand(
                        evolveHistoricalEnvironment(
                          evolveHistoricalEndpointMetadata(
                            evolveHistoricalServicePort(
                              evolveHistoricalTimestamps(
                                evolveHistoricalContainerUser(
                                  evolveHistoricalProbePort(
                                    evolveHistoricalReadiness(
                                      evolveHistoricalShorthand(
                                        evolveHistoricalNetworks(
                                          evolveHistoricalNativeInit(
                                            evolveHistoricalProjectUser(repairedLandofile(), "plain"),
                                          ),
                                          "bare",
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                                "bare",
                              ),
                            ),
                          ),
                        ),
                        "bare",
                      ),
                    ),
                    "bare",
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );

const beforeSchemaParity = (): JsonSchema =>
  evolveHistoricalExtraArgs(
    evolveHistoricalRouteText(
      evolveHistoricalServiceKeys(evolveHistoricalEndpointKind(historicalLandofile(), "bare")),
    ),
  );

const beforeToolingPrompt = (): JsonSchema =>
  evolveHistoricalBuildPrepare(
    evolveHistoricalBuildSteps(
      evolveHistoricalWhenStopped(
        evolveHistoricalIni(
          evolveHistoricalEnvironmentName(
            evolveHistoricalScheduleOverlap(
              evolveHistoricalPrimary(
                evolveHistoricalMountCreateHostPath(
                  evolveHistoricalPackageCache(
                    evolveHistoricalDotenv(
                      evolveHistoricalRouteMembers(evolveSchemaParity(beforeSchemaParity(), "bare")),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );

const expectedLandofile = (): JsonSchema =>
  evolveHistoricalEventEphemeral(
    evolveHistoricalBuildSources(evolveHistoricalToolingPrompt(beforeToolingPrompt(), "bare")),
  );

describe("closed x-* extension artifact repair", () => {
  test("pins the independently reviewed tooling sensitivity delta and source provenance", async () => {
    const bytes = await Bun.file(
      resolve(import.meta.dirname, "fixtures/x-extension-tooling-sensitivity.delta.json"),
    ).bytes();
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      "32d02a24f561514a3b608d736cf9a991d3fa1f2ba80c23b16991440a25ea6b5a",
    );
    expect(sensitivityDelta.provenance).toEqual({
      commit: "34e17e671c0864ac6db5c046c8c4a0491a8aef0b",
      sources: { "sdk/src/schema/tooling-input.ts": "b95e4ef6ae6ef905e4db52ad25496fd84843e5c4" },
    });
  });

  test.each(["flags", "args"])(
    "replays sensitivity only onto the exact historical %s declaration",
    (field) => {
      const before = schemaAt(
        repairedLandofile(),
        `$.tooling.additionalProperties.${field}.additionalProperties`,
      );
      const serialized = JSON.stringify(before);
      const evolved = evolveHistoricalToolingSensitivity(before, "bare");
      const { sensitive, ...properties } = requireObject(
        evolved.properties,
        "evolved declaration properties",
      );
      expect(sensitive).toEqual({ type: "boolean", enum: [true] });
      assertProofEquals({ ...evolved, properties }, before);
      expect(JSON.stringify(before)).toBe(serialized);
      assertProofEquals(evolveHistoricalToolingSensitivity(before, "authoring"), before);
      for (const altered of [
        { ...before, minProperties: 1 },
        { ...before, required: ["description"] },
        { ...before, additionalProperties: true },
        { ...before, properties: { ...properties, choices: { type: "string" } } },
        { ...before, properties: { ...properties, sensitive: { type: "boolean" } } },
      ]) {
        const input = normalizeJsonSchema(altered);
        assertProofEquals(evolveHistoricalToolingSensitivity(input, "bare"), input);
        expect(jsonEquals(evolved, input)).toBe(false);
      }
      for (const sensitive of [{ type: "boolean" }, { type: "boolean", enum: [false] }, { not: {} }]) {
        expect(jsonEquals(evolved, { ...evolved, properties: { ...properties, sensitive } })).toBe(false);
      }
      expect(jsonEquals(evolved, { ...evolved, properties })).toBe(false);
      expect(jsonEquals(evolved, { ...evolved, required: ["sensitive"] })).toBe(false);
    },
  );

  test("records the captured base artifact provenance", () => {
    expect(captured.provenanceCommit).toBe("15133ee26729942dde7b9d4f0e033b4ced46406d");
    expect(captured.pattern).toBe(EXTENSION_PATTERN);
  });

  test("pins historical repair independently of later shorthand evolution", () => {
    const repairedCapture = normalizeJsonSchema(
      requireObject(repairClosedExtension(captured.landofile), "repaired capture"),
    );
    expect(createHash("sha256").update(JSON.stringify(repairedCapture)).digest("hex")).toBe(
      "3e1bf2dce0e33bc8d22bc9664928c429355c5866dda24640dd9e6372be4e7ba2",
    );
    expect(shorthandDelta.provenanceCommit).toBe("4b13bf3bf278475b194cf0d82a3bc01de83325b2");
    expect(timestampsDelta.provenanceCommit).toBe("08d1490c6ae5773be71abfd3283faf8ebe4f9189");
    expect(includeChecksumDelta.provenanceCommit).toBe("e397cae8cb39233d4ec3a693dc533549f7cbb7f3");
    expect(includeWhenDelta.provenanceCommit).toBe("ddce3e78790bd7522778b7e5f813a4a07294c2b2");
  });

  test("repairs the captured landofile onto every current production embedding", async () => {
    // Given the normalized base landofile captured from commit 15133ee26, plus reviewed shorthand and port narrowing.
    const repaired = expectedLandofile();
    const surfaces = [
      ...CONFIG_COMMANDS.map((command) => `command:${command}`),
      "schema:TemplateRenderContext",
    ];
    // When each current embedding is normalized with the lawful normalizer.
    for (const surface of surfaces) {
      const current = configOutputLandofile(await loadNormalizedArtifact(surface));
      // Then the whole subtree matches, including the nested service map.
      assertProofEquals(repaired, current);
    }
    const shapeServices = schemaAt(await loadNormalizedArtifact("schema:LandofileShape"), "$.services");
    const expectedServices = schemaAt(repaired, "$.services");
    assertProofEquals(expectedServices, shapeServices);
    for (const stage of ["LoadScopedLandofile", "IdentityScopedLandofile", "ServiceScopedLandofile"]) {
      const services = schemaAt(await loadNormalizedArtifact(`schema:${stage}`), "$.document.services");
      assertProofEquals(expectedServices, services);
    }
  });

  test("repairs the captured network map onto every current service schema", async () => {
    const repaired = evolveHistoricalNetworks(
      normalizeJsonSchema(requireObject(repairClosedExtension(captured.networks), "repaired networks")),
      "bare",
    );
    for (const schemaId of NETWORK_SERVICE_CONFIGS) {
      const current = schemaAt(await loadNormalizedArtifact(`schema:${schemaId}`), "$.networks");
      assertProofEquals(repaired, current);
    }
  });

  test("locks translator context keywords independently of the wire union proofs", async () => {
    const context = schemaAt(await loadNormalizedArtifact("schema:ConfigTranslateEncodeInput"), "$.context");
    expect(context.propertyNames).toBeUndefined();
    expect(context.additionalProperties).toBe(false);
    expect(context.patternProperties).toEqual({ [EXTENSION_PATTERN]: {} });
    const properties = requireObject(context.properties, "context properties");
    const { primary, ...historicalProperties } = properties;
    expect(primary).toEqual(landofilePrimary);
    expect(Object.keys(properties).sort()).toEqual([...parityContext.keys, "primary"].sort());
    expect(schemaDigest(blankContextBody({ ...context, properties: historicalProperties }))).toBe(
      parityContext.bodySha256,
    );
    const historical = { ...context, propertyNames: captured.contextPropertyNames };
    Reflect.deleteProperty(historical, "additionalProperties");
    Reflect.deleteProperty(historical, "patternProperties");
    const findings = classifySchemaChange(historical, context, "strict");
    expect(findings.map((finding) => finding.path).sort()).toEqual([
      "$.additionalProperties",
      "$.patternProperties",
      "$.propertyNames",
    ]);
    expect(findings.every((finding) => finding.accepted === false)).toBe(true);
  });

  test("shows the historical propertyNames pattern rejects a declared name", () => {
    const pattern = new RegExp(EXTENSION_PATTERN);
    expect(pattern.test("name")).toBe(false);
    expect(pattern.test("x-team")).toBe(true);
    expect(pattern.test("x-")).toBe(true);
    expect(pattern.test("x-\nmore")).toBe(true);
    expect(pattern.test("X-team")).toBe(false);
    expect(pattern.test("x_team")).toBe(false);
    expect(captured.contextPropertyNames).toEqual({ pattern: EXTENSION_PATTERN, type: "string" });
  });

  test("admits declared names and x- extensions on the current command schema", async () => {
    const landofile = configOutputLandofile(await loadNormalizedArtifact("command:app:config"));
    expect(admitsExtensionKey(landofile, "name")).toBe(true);
    expect(admitsDeclaredName(landofile, "myapp")).toBe(true);
    expect(admitsExtensionKey(landofile, "x-team")).toBe(true);
    expect(admitsExtensionKey(landofile, "x-")).toBe(true);
    expect(admitsExtensionKey(landofile, "x-\nmore")).toBe(true);
    expect(admitsExtensionKey(landofile, "other")).toBe(false);
    expect(admitsExtensionKey(landofile, "X-team")).toBe(false);
    expect(admitsExtensionKey(landofile, "x_team")).toBe(false);
    expect(admitsExtensionKey(landofile, "xteam")).toBe(false);
    expect(admitsDeclaredName(landofile, 42)).toBe(false);
  });

  test("keeps runtime key admission aligned with the repaired artifact", () => {
    const decode = Schema.decodeUnknownResult(LandofileShape);
    for (const key of ["x-team", "x-", "x-\nmore"]) {
      expect(
        Result.isSuccess(
          decode({ name: "myapp", [key]: { values: [null, 1, true] } }, { onExcessProperty: "error" }),
        ),
      ).toBe(true);
    }
    for (const key of ["other", "X-team", "x_team"]) {
      expect(Result.isFailure(decode({ name: "myapp", [key]: true }, { onExcessProperty: "error" }))).toBe(
        true,
      );
    }
    expect(Result.isFailure(decode({ name: 42 }, { onExcessProperty: "error" }))).toBe(true);
  });

  test("still flags the old artifact unless the exception path and surface match", async () => {
    const current = configOutputLandofile(await loadNormalizedArtifact("command:app:config"));
    const findings = classifySchemaChange(
      { type: "object", properties: { landofile: capturedLandofile } },
      { type: "object", properties: { landofile: current } },
      "output",
    );
    expect(findings.map((finding) => `${finding.changeKind} ${finding.path}`).sort()).toEqual([
      "property-added $.landofile.primary",
      "property-added $.landofile.serviceDefaults",
      "property-removed $.landofile.env_file",
      `union-narrowed ${toolingDefaultsVarsUnionPath}`,
      "unsupported-construct $.landofile.events.post-destroy.items.anyOf",
      "unsupported-construct $.landofile.events.post-init.items.anyOf",
      "unsupported-construct $.landofile.events.post-rebuild.items.anyOf",
      "unsupported-construct $.landofile.events.post-restart.items.anyOf",
      "unsupported-construct $.landofile.events.post-start.items.anyOf",
      "unsupported-construct $.landofile.events.post-stop.items.anyOf",
      "unsupported-construct $.landofile.events.pre-destroy.items.anyOf",
      "unsupported-construct $.landofile.events.pre-init.items.anyOf",
      "unsupported-construct $.landofile.events.pre-rebuild.items.anyOf",
      "unsupported-construct $.landofile.events.pre-restart.items.anyOf",
      "unsupported-construct $.landofile.events.pre-start.items.anyOf",
      "unsupported-construct $.landofile.events.pre-stop.items.anyOf",
      "unsupported-construct $.landofile.toolingDefaults.env.anyOf",
      "unsupported-keyword $.landofile.additionalProperties",
      "unsupported-keyword $.landofile.events.additionalProperties",
      "unsupported-keyword $.landofile.patternProperties",
      "unsupported-keyword $.landofile.propertyNames",
      "unsupported-keyword $.landofile.proxy.additionalProperties",
      "unsupported-keyword $.landofile.services.additionalProperties",
      "unsupported-keyword $.landofile.services.patternProperties",
      "unsupported-keyword $.landofile.tooling.additionalProperties",
    ]);
    expect(findings.find((finding) => finding.path === toolingDefaultsVarsUnionPath)?.verdict).toBe(
      "compatible",
    );
    expect(findings.every((finding) => finding.accepted === false)).toBe(true);
    const reviewedFinding = findings.find((finding) => finding.path === "$.landofile.propertyNames");
    if (reviewedFinding === undefined) throw new Error("expected the propertyNames finding");
    const exact: CompatibilityException = {
      fingerprint: reviewedFinding.fingerprint,
      changeKind: "unsupported-keyword",
      locations: [{ surface: "command:app:config", path: "$.landofile.propertyNames" }],
      justification: CLOSED_EXTENSION_JUSTIFICATION,
    };
    const accepted = acceptCompatibilityExceptions("command:app:config", findings, [exact]);
    expect(accepted.find((finding) => finding.path === "$.landofile.propertyNames")?.accepted).toBe(true);
    expect(
      accepted
        .filter((finding) => finding.path !== "$.landofile.propertyNames")
        .every((finding) => !finding.accepted),
    ).toBe(true);
    const wrongPath = acceptCompatibilityExceptions("command:app:config", findings, [
      {
        ...exact,
        locations: [{ surface: "command:app:config", path: "$.landofile.services.propertyNames" }],
      },
    ]);
    expect(wrongPath.every((finding) => finding.accepted === false)).toBe(true);
    const wrongSurface = acceptCompatibilityExceptions("command:app:config", findings, [
      { ...exact, locations: [{ surface: "command:app:missing", path: "$.landofile.propertyNames" }] },
    ]);
    expect(wrongSurface.every((finding) => finding.accepted === false)).toBe(true);
    const networks = schemaAt(await loadNormalizedArtifact("schema:DotnetServiceConfig"), "$.networks");
    const networkFindings = classifySchemaChange(
      { type: "object", properties: { networks: captured.networks } },
      { type: "object", properties: { networks } },
      "strict",
    );
    expect(networkFindings.map((finding) => `${finding.changeKind} ${finding.path}`)).toEqual([
      "unsupported-construct $.networks.anyOf",
    ]);
    expect(networkFindings.every((finding) => finding.accepted === false)).toBe(true);
  });

  test("replays the port narrowing onto the service config only", () => {
    const repaired = repairedLandofile();
    const evolved = evolveHistoricalServicePort(repaired);
    const service = (graph: JsonSchema) =>
      requireObject(schemaAt(graph, "$.services.additionalProperties").properties, "service properties");
    expect(service(evolved).port).toEqual(CURRENT_SERVICE_PORT);
    expect(service(evolved).healthcheck).toEqual(service(repaired).healthcheck);
    assertProofEquals({ ...service(evolved), port: null }, { ...service(repaired), port: null });
    assertProofEquals(
      { ...evolved, properties: { ...requireObject(evolved.properties, "p"), services: null } },
      { ...repaired, properties: { ...requireObject(repaired.properties, "p"), services: null } },
    );
  });

  test("fails when an unrelated field in the repaired subtree changes", async () => {
    const repaired = expectedLandofile();
    const current = configOutputLandofile(await loadNormalizedArtifact("command:app:config"));
    assertProofEquals(repaired, current);
    const properties = requireObject(current.properties, "properties");
    const mutated: JsonSchema = { ...current, properties: { ...properties, name: { type: "number" } } };
    expect(jsonEquals(repaired, mutated)).toBe(false);
  });

  test.each(["healthcheck", "readiness"])(
    "rejects a constraint hidden inside the approved %s union",
    async (field) => {
      const expected = expectedLandofile();
      const current = configOutputLandofile(await loadNormalizedArtifact("command:app:config"));
      const properties = requireObject(current.properties, "properties");
      const services = requireObject(properties.services, "services");
      const patterns = requireObject(services.patternProperties, "service name patterns");
      const serviceProperties = requireObject(patterns[SERVICE_KEY_PATTERN], "service");
      const fields = requireObject(serviceProperties.properties, "service properties");
      const healthcheck = requireObject(fields[field], field);
      if (!Array.isArray(healthcheck.anyOf)) throw new Error("approved healthcheck union missing");
      const argv = healthcheck.anyOf.find(
        (branch) => isJsonObject(branch) && branch.type === "array" && isJsonObject(branch.items),
      );
      if (!isJsonObject(argv) || !isJsonObject(argv.items)) throw new Error("approved argv branch missing");
      const tightened = { ...argv, items: { ...argv.items, type: "number" } };
      const mutated: JsonSchema = {
        ...current,
        properties: {
          ...properties,
          services: {
            ...services,
            patternProperties: {
              ...patterns,
              [SERVICE_KEY_PATTERN]: {
                ...serviceProperties,
                properties: {
                  ...fields,
                  [field]: {
                    ...healthcheck,
                    anyOf: healthcheck.anyOf.map((branch) => (branch === argv ? tightened : branch)),
                  },
                },
              },
            },
          },
        },
      };
      assertProofEquals(expected, current);
      expect(jsonEquals(expected, mutated)).toBe(false);
    },
  );

  test("does not repair a tighter propertyNames constraint", () => {
    const tighter: JsonSchema = {
      type: "object",
      properties: { name: { type: "string" } },
      propertyNames: { type: "string", pattern: EXTENSION_PATTERN, minLength: 4 },
    };
    const closed: JsonSchema = {
      type: "object",
      properties: { name: { type: "string" } },
      additionalProperties: false,
      patternProperties: { [EXTENSION_PATTERN]: {} },
    };
    const repaired = normalizeJsonSchema(requireObject(repairClosedExtension(tighter), "tighter"));
    expect(jsonEquals(repaired, normalizeJsonSchema(closed))).toBe(false);
    expect(classifySchemaChange(tighter, closed, "strict").length).toBeGreaterThan(0);
  });
});
