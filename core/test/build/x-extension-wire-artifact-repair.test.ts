import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

import {
  acceptCompatibilityExceptions,
  classifySchemaChange,
} from "../../../scripts/schema-compatibility/classifier.ts";
import { isJsonObject, jsonEquals } from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { evolveHistoricalAppMountAcceleration } from "./x-extension-app-mount-acceleration-proof.ts";
import { evolveHistoricalAuthoringProjection } from "./x-extension-authoring-projection-proof.ts";
import { evolveHistoricalBuildPrepare } from "./x-extension-build-prepare-proof.ts";
import { evolveHistoricalBuildSources } from "./x-extension-build-sources-proof.ts";
import { evolveHistoricalBuildSteps } from "./x-extension-build-steps-proof.ts";
import { loadNormalizedArtifact, repairClosedExtension, schemaAt } from "./x-extension-closed-record.ts";
import { evolveHistoricalConsolePort } from "./x-extension-console-port-proof.ts";
import { evolveHistoricalDeprecationNotice } from "./x-extension-deprecation-notice-proof.ts";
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
import { evolveHistoricalIncludeChecksum } from "./x-extension-include-checksum-proof.ts";
import { evolveHistoricalIncludeWhen } from "./x-extension-include-when-proof.ts";
import { evolveHistoricalIni } from "./x-extension-ini-proof.ts";
import { evolveHistoricalMountCreateHostPath } from "./x-extension-mount-create-host-path-proof.ts";
import { evolveHistoricalNetworks } from "./x-extension-networks-proof.ts";
import { evolveHistoricalPackageCache } from "./x-extension-package-cache-proof.ts";
import { evolveHistoricalPrimary } from "./x-extension-primary-proof.ts";
import { evolveHistoricalProjectUser } from "./x-extension-project-user-proof.ts";
import { assertProofEquals } from "./x-extension-proof-assertion.ts";
import { evolveHistoricalReadiness } from "./x-extension-readiness-proof.ts";
import { evolveHistoricalScheduleOverlap } from "./x-extension-schedule-overlap-proof.ts";
import { evolveHistoricalSchedule } from "./x-extension-schedule-proof.ts";
import { evolveSchemaParity } from "./x-extension-schema-parity-proof.ts";
import { evolveHistoricalServiceCreds } from "./x-extension-service-creds-proof.ts";
import { evolveHistoricalServiceKeys } from "./x-extension-service-keys-proof.ts";
import { evolveHistoricalShorthand } from "./x-extension-shorthand-proof.ts";
import { evolveHistoricalSqliteTarget } from "./x-extension-sqlite-proof.ts";
import { evolveHistoricalSwarmReservations } from "./x-extension-swarm-reservations-proof.ts";
import { evolveHistoricalTimestamps } from "./x-extension-timestamps-proof.ts";
import { evolveHistoricalToolingPrompt } from "./x-extension-tooling-prompt-proof.ts";
import {
  evolveHistoricalToolingSensitivity,
  evolveHistoricalToolingShorthand,
  evolveHistoricalToolingWrapper,
} from "./x-extension-tooling-shorthand-proof.ts";
import { evolveHistoricalToolingVars } from "./x-extension-tooling-vars-proof.ts";
import { typedCaptured } from "./x-extension-typed-checkpoint.ts";
import { evolveHistoricalUploadDirs } from "./x-extension-upload-dirs-proof.ts";
import { evolveHistoricalWhenStopped } from "./x-extension-when-stopped-proof.ts";
import {
  WIRE_TARGETS,
  atWirePath,
  evolveHistoricalRecipeSecretReferences,
  tightenWireString,
  wireObject,
} from "./x-extension-wire-proof.ts";

const capture = wireObject(
  await Bun.file(resolve(import.meta.dirname, "fixtures/x-extension-wire.base.json")).json(),
);
if (typeof capture.gzipBase64 !== "string") throw new Error("Missing captured wire bytes");
const bytes = Bun.gunzipSync(Buffer.from(capture.gzipBase64, "base64"));
const payload = wireObject(JSON.parse(new TextDecoder().decode(bytes)));
const input = wireObject(payload.input);
const fragmentFromInput = (input: ReturnType<typeof wireObject>) => {
  if (!Array.isArray(input.anyOf)) throw new Error("Missing captured input union");
  const documentSet = wireObject(
    input.anyOf.find(
      (branch) =>
        isJsonObject(branch) &&
        isJsonObject(branch.properties) &&
        "currentLowerV4Fragments" in branch.properties,
    ),
  );
  return schemaAt(documentSet, "$.currentLowerV4Fragments.items.fragment");
};
const captured = {
  input,
  fragment: fragmentFromInput(input),
  services: wireObject(payload.services),
};
const directiveCapture = wireObject(
  await Bun.file(resolve(import.meta.dirname, "fixtures/x-extension-wire.directives.json")).json(),
);
if (typeof directiveCapture.gzipBase64 !== "string") throw new Error("Missing directive capture bytes");
const directiveBytes = Bun.gunzipSync(Buffer.from(directiveCapture.gzipBase64, "base64"));
const directivePayload = wireObject(JSON.parse(new TextDecoder().decode(directiveBytes)));
const directiveInput = wireObject(directivePayload.input);
const directiveCaptured = {
  input: directiveInput,
  fragment: fragmentFromInput(directiveInput),
  services: wireObject(directivePayload.services),
};

// Graph normalization is synchronous and slow; cached inputs leave no IO yield before it.
const WIRE_TEST_TIMEOUT_MS = 120_000;
// Each evolved baseline depends only on its source subtree, and each surface artifact
// normalizes identically for every test, so compute both once per file.
const evolvedTypedCache = new Map<
  keyof typeof typedCaptured,
  ReturnType<typeof evolveHistoricalAppMountAcceleration>
>();
const evolvedTyped = (source: keyof typeof typedCaptured) => {
  const cached = evolvedTypedCache.get(source);
  if (cached !== undefined) return cached;
  const historical = evolveHistoricalConsolePort(
    evolveHistoricalToolingSensitivity(
      evolveHistoricalAppMountAcceleration(
        evolveHistoricalToolingShorthand(
          evolveHistoricalEnvironment(
            evolveHistoricalEndpointMetadata(
              evolveHistoricalIncludeChecksum(
                evolveHistoricalTimestamps(
                  evolveHistoricalReadiness(
                    evolveHistoricalShorthand(
                      evolveHistoricalNetworks(
                        normalizeJsonSchema(wireObject(repairClosedExtension(typedCaptured[source]))),
                        "authoring",
                      ),
                    ),
                    "authoring",
                  ),
                  "authoring",
                ),
              ),
            ),
            "authoring",
          ),
          "authoring",
        ),
      ),
      "authoring",
    ),
  );
  const projected = evolveHistoricalDeprecationNotice(
    evolveHistoricalToolingWrapper(
      evolveHistoricalUploadDirs(
        evolveHistoricalIncludeWhen(
          evolveHistoricalProjectUser(
            evolveHistoricalAuthoringProjection(historical, source),
            source === "services" ? "plain" : "directive",
          ),
        ),
      ),
    ),
    source,
  );
  const beforeEndpointKind = evolveHistoricalSchedule(
    evolveHistoricalServiceCreds(
      evolveHistoricalSwarmReservations(evolveHistoricalToolingVars(evolveHistoricalSqliteTarget(projected))),
    ),
  );
  const evolved = evolveHistoricalServiceKeys(
    evolveHistoricalEndpointKind(beforeEndpointKind, "wire"),
    source === "fragment" ? "landofile" : source,
  );
  const beforePrompt = evolveHistoricalBuildPrepare(
    evolveHistoricalBuildSteps(
      evolveHistoricalWhenStopped(
        evolveHistoricalIni(
          evolveHistoricalEnvironmentName(
            evolveHistoricalScheduleOverlap(
              evolveHistoricalPrimary(
                evolveHistoricalMountCreateHostPath(
                  evolveHistoricalPackageCache(
                    evolveHistoricalDotenv(
                      evolveHistoricalRouteMembers(
                        evolveSchemaParity(
                          evolveHistoricalExtraArgs(evolveHistoricalRouteText(evolved, "authoring")),
                          source,
                        ),
                        "authoring",
                      ),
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
  const expected = evolveHistoricalEventEphemeral(
    evolveHistoricalBuildSources(evolveHistoricalToolingPrompt(beforePrompt, "directive")),
  );
  const result = source === "input" ? evolveHistoricalRecipeSecretReferences(expected) : expected;
  evolvedTypedCache.set(source, result);
  return result;
};
const artifactCache = new Map<string, ReturnType<typeof loadNormalizedArtifact>>();
const currentArtifact = (surface: string) => {
  const cached = artifactCache.get(surface);
  if (cached !== undefined) return cached;
  const loaded = loadNormalizedArtifact(surface);
  artifactCache.set(surface, loaded);
  return loaded;
};

describe("embedded wire closed x-* artifact repair", () => {
  test("pins the complete unmodified historical capture", () => {
    expect(capture.provenanceCommit).toBe("15133ee26729942dde7b9d4f0e033b4ced46406d");
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      "77b738b3e40b263ef65c47bd7d225e7297952b6d79a70a586949ef6fd119a514",
    );
  });

  test("pins the reviewed directive transport capture independently of the historical repair", () => {
    expect(directiveCapture.provenanceCommit).toBe("31996b06836f2647a61851f5a8d337df6d61ba23");
    expect(createHash("sha256").update(directiveBytes).digest("hex")).toBe(
      "28de00715c624a03f017e473db4124e9c137dae14064669f3957429c501be10a",
    );
    expect(jsonEquals(directiveCaptured.fragment, captured.fragment)).toBe(false);
  });

  test("pins repaired directive trees before applying subsequent grammar evolution", () => {
    const digests = {
      input: "b68b8625a33bcdcbeae07d9790e192345040b01f3e6491c6f492cb3a9f9d5903",
      services: "4a62c70951b94daa5a71e73b4f2589383a01e7eaca222742e02857c5ceb0e714",
      fragment: "5b719fe13342c9c39fda1d6b9405520ef5bde97c3b074b7d8578b66baa166a1b",
    };
    for (const source of ["input", "services", "fragment"] as const) {
      const repaired = normalizeJsonSchema(wireObject(repairClosedExtension(directiveCaptured[source])));
      expect(createHash("sha256").update(JSON.stringify(repaired)).digest("hex")).toBe(digests[source]);
    }
  }, 120_000);

  test("collapses an identifier-only local ref onto the same normalized graph", async () => {
    const historical = evolveHistoricalConsolePort(
      evolveHistoricalAppMountAcceleration(
        evolveHistoricalEnvironment(
          evolveHistoricalEndpointMetadata(
            evolveHistoricalTimestamps(
              evolveHistoricalReadiness(
                evolveHistoricalShorthand(
                  evolveHistoricalNetworks(
                    normalizeJsonSchema(wireObject(repairClosedExtension(typedCaptured.services))),
                    "authoring",
                  ),
                ),
                "authoring",
              ),
              "authoring",
            ),
          ),
          "authoring",
        ),
      ),
    );
    const beforeEndpointKind = evolveHistoricalSchedule(
      evolveHistoricalServiceCreds(
        evolveHistoricalSwarmReservations(
          evolveHistoricalSqliteTarget(
            evolveHistoricalUploadDirs(
              evolveHistoricalProjectUser(
                evolveHistoricalAuthoringProjection(historical, "services"),
                "plain",
              ),
            ),
          ),
        ),
      ),
    );
    const historicalRepair = evolveHistoricalExtraArgs(
      evolveHistoricalRouteText(
        evolveHistoricalServiceKeys(evolveHistoricalEndpointKind(beforeEndpointKind, "wire"), "services"),
        "authoring",
      ),
    );
    const repaired = evolveHistoricalBuildSources(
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
                          evolveHistoricalRouteMembers(
                            evolveSchemaParity(historicalRepair, "services"),
                            "authoring",
                          ),
                        ),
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
    const current = schemaAt(
      await loadNormalizedArtifact("schema:ConfigTranslateEncodeInput"),
      "$.context.services",
    );
    const aliased = normalizeJsonSchema({ $defs: { Services: current }, $ref: "#/$defs/Services" });
    const drifted = normalizeJsonSchema({
      $defs: { Services: { type: "number" } },
      $ref: "#/$defs/Services",
    });
    assertProofEquals(repaired, current);
    assertProofEquals(repaired, aliased);
    expect(Object.hasOwn(aliased, "$ref")).toBe(false);
    expect(jsonEquals(repaired, drifted)).toBe(false);
  });

  test("refuses to narrow an altered historical recipe secret record", () => {
    const { input } = typedCaptured;
    if (!Array.isArray(input.anyOf)) throw new Error("Missing captured input union");
    const anyOf = input.anyOf.map((entry) => {
      if (!isJsonObject(entry) || !isJsonObject(entry.properties)) return entry;
      if (!("secretAnswers" in entry.properties)) return entry;
      const record = wireObject(entry.properties.secretAnswers);
      return {
        ...entry,
        properties: { ...entry.properties, secretAnswers: { ...record, minProperties: 1 } },
      };
    });
    expect(() => evolveHistoricalRecipeSecretReferences({ ...input, anyOf })).toThrow(
      "Historical recipe secret answers differ from the reviewed wire schema",
    );
  });

  for (const [id, path, source] of WIRE_TARGETS) {
    const surface = `schema:${id}`;
    test(
      `proves the complete directive-capable ${id} ${path} subtree`,
      async () => {
        // Given the independently pinned typed grammar, with every union alternative intact.
        const current = schemaAt(await currentArtifact(surface), path);
        // When the separately reviewed evolutions, including include conditions, follow closed-x repair.
        const repaired = evolvedTyped(source);
        // Then the entire normalized subtree matches, not just the reported keyword.
        assertProofEquals(repaired, current);
        expect(classifySchemaChange(repaired, current, "strict")).toEqual([]);
      },
      WIRE_TEST_TIMEOUT_MS,
    );

    test(
      `requires exact acceptance for raw ${id} ${path}`,
      async () => {
        // Given the unrepaired capture at the actual reported surface path.
        const current = schemaAt(await currentArtifact(surface), path);
        const before = atWirePath(captured[source], path);
        // When classified without altering the baseline or suppressing unions.
        const findings = classifySchemaChange(before, atWirePath(current, path), "strict");
        // Then raw findings stay unknown and only the exact surface/path can accept them.
        expect(findings).toMatchObject([
          {
            verdict: "unknown",
            changeKind: "unsupported-construct",
            path: `${path}.anyOf`,
            accepted: false,
          },
        ]);
        expect(findings).toHaveLength(1);
        const exact = (location: { readonly surface: string; readonly path: string }) => [
          {
            fingerprint: findings[0]?.fingerprint ?? "",
            changeKind: "unsupported-construct",
            locations: [location],
            justification: "Reviewed directive transport change.",
          },
        ];
        const reviewedAt = exact({ surface, path: `${path}.anyOf` });
        expect(acceptCompatibilityExceptions(surface, findings, reviewedAt)[0]?.accepted).toBe(true);
        expect(acceptCompatibilityExceptions(`${surface}:wrong`, findings, reviewedAt)[0]?.accepted).toBe(
          false,
        );
        expect(
          acceptCompatibilityExceptions(surface, findings, exact({ surface, path: `${path}.anyOf.wrong` }))[0]
            ?.accepted,
        ).toBe(false);
      },
      WIRE_TEST_TIMEOUT_MS,
    );

    test(
      `rejects an unrelated value constraint hidden by ${id} ${path}.anyOf`,
      async () => {
        // Given a current subtree whose first string constraint is independently tightened.
        const current = schemaAt(await currentArtifact(surface), path);
        const mutated = normalizeJsonSchema(wireObject(tightenWireString(current)));
        const repaired = evolvedTyped(source);
        assertProofEquals(repaired, current);
        // When the conservative classifier still reports the same coarse union delta.
        const findings = classifySchemaChange(
          atWirePath(captured[source], path),
          atWirePath(mutated, path),
          "strict",
        );
        expect(findings.map((entry) => entry.path)).toEqual([`${path}.anyOf`]);
        // Then whole-subtree equality detects the change despite the coarse exception.
        expect(jsonEquals(repaired, mutated)).toBe(false);
        expect(jsonEquals(current, mutated)).toBe(false);
      },
      WIRE_TEST_TIMEOUT_MS,
    );
  }
});
