import { expect, test } from "bun:test";
import {
  decodeLandofileAuthoringLayer,
  decodeLandofileLayer,
  mergeLandofiles,
  override,
  reset,
} from "@lando/sdk/landofile";
import { Cause, Effect } from "effect";

const decode = (value: unknown) => Effect.runSync(decodeLandofileLayer(".lando.local.yml", value));

test.each([
  ["runtime", decodeLandofileLayer],
  ["authoring", decodeLandofileAuthoringLayer],
] as const)("%s layer keeps name-only guidance distinct from value guidance", (_stage, decodeLayer) => {
  const failure = (value: unknown) => {
    const result = Effect.runSync(Effect.result(decodeLayer(".lando.local.yml", value)));
    if (result._tag !== "Failure" || result.failure._tag !== "LandofileValidationError")
      throw new Error("Expected a layer validation error");
    return result.failure;
  };
  const nameOnly = failure({ services: { "Bad Name": {} } });
  const nameWithDirective = failure({
    services: { "Bad Name": {}, web: { working_dir: override("/app") } },
  });
  const valueOnly = failure({ services: { web: { working_dir: 42 } } });
  const mixed = failure({ services: { "Bad Name": { working_dir: 42 } } });

  expect(nameOnly.issues.map(({ path, kind }) => ({ path, kind }))).toEqual([
    { path: ["services", "Bad Name"], kind: "key-name" },
  ]);
  expect(mixed.issues.map(({ path, kind }) => ({ path, kind }))).toEqual([
    { path: ["services", "Bad Name"], kind: "key-name" },
    { path: ["services", "Bad Name", "working_dir"], kind: "type" },
  ]);
  expect(nameOnly.remediation).not.toBe(valueOnly.remediation);
  expect(nameWithDirective.remediation).toBe(nameOnly.remediation);
});

test("canonical authored resets beat sibling service fields", () => {
  const result = decode({
    services: {
      web: {
        working_dir: override("/app"),
        env_file: override([".env"]),
        depends_on: reset(),
      },
    },
  });
  expect(result).toHaveProperty(["services", "web"], {
    working_dir: override("/app"),
    env_file: override([".env"]),
    depends_on: reset(),
  });
});

test("whole-field overrides wrap decoded transformed values", () => {
  const result = decode({
    services: { web: { environment: override(["FOO=bar"]), depends_on: override(["db"]) } },
  });
  expect(result).toHaveProperty(["services", "web"], {
    environment: override({ FOO: "bar" }),
    depends_on: override([{ service: "db" }]),
  });
});

test("stable list-item members retain operations", () => {
  const result = decode({ services: { web: { routes: [{ hostname: "web.test", filters: override([]) }] } } });
  expect(result).toHaveProperty(["services", "web"], {
    routes: [{ hostname: "web.test", filters: override([]) }],
  });
});

test.each([
  { services: { web: { environmnt: reset() } } },
  { services: { web: { endpoints: [override("ui=http:80")] } } },
  { services: { web: { endpoints: [{ kind: "internal", name: override("ui") }] } } },
  { services: { web: { routes: [{ hostname: override("web.test") }] } } },
  { services: { web: { depends_on: { db: { condition: reset() } } } } },
  {
    services: {
      web: { routes: [{ hostname: "web.test", filters: [{ kind: "stripPrefix", prefix: reset() }] }] },
    },
  },
])("rejects unknown, identity, required, or reshaped directive paths %j", (value) => {
  expect(() => decode(value)).toThrow();
});

test("reset suppresses a decode-synthesized default", () => {
  const result = decode({
    tooling: {
      check: { cmd: "true", deprecated: { since: "4.2.0", note: "Use another task.", severity: reset() } },
    },
  });
  expect(mergeLandofiles([result])).toEqual({
    tooling: { check: { cmd: "true", deprecated: { since: "4.2.0", note: "Use another task." } } },
  });
});

test("an authored canonical reset is retained on the Compose member", () => {
  // Given a canonical Compose member reset.
  const result = decode({ services: { web: { working_dir: reset() } } });
  // Then the reset remains on that member.
  expect(result).toHaveProperty(["services", "web"], { working_dir: reset() });
});

test("legacy camelCase service keys are unknown authored targets", () => {
  // Given resets authored with removed Lando camelCase aliases.
  expect(() => decode({ services: { web: { envFile: reset(), dependsOn: reset() } } })).toThrow(
    "Unknown authored target key",
  );
  expect(() => decode({ services: { web: { workingDirectory: reset() } } })).toThrow(
    "Unknown authored target key",
  );
  // A foreign camelCase sibling next to a canonical member still fails layer admission.
  expect(() => decode({ services: { web: { workingDirectory: "/alias", working_dir: reset() } } })).toThrow(
    "Invalid Landofile layer",
  );
});

test.each([
  { services: { web: { environment: [reset()] } } },
  { services: { web: { depends_on: [{ service: reset() }] } } },
  {
    services: {
      web: {
        routes: [{ hostname: "web.test", filters: [{ name: override("f"), kind: "redirect", to: "/" }] }],
      },
    },
  },
  { services: override({ web: reset() }), name: override(reset()) },
])("rejects sequence-element, identity, and nested-wrapper directives %j", (value) => {
  // Given a placement that cannot survive layer decoding; when decoded.
  const exit = Effect.runSyncExit(decodeLandofileLayer(".lando.local.yml", value));
  // Then the layer fails as a tagged validation error with remediation.
  expect(exit._tag).toBe("Failure");
  if (exit._tag !== "Failure") return;
  const error = Cause.findErrorOption(exit.cause);
  expect(error._tag === "Some" ? error.value._tag : undefined).toBe("LandofileValidationError");
  expect(error._tag === "Some" ? error.value.message : "").toContain("!override the containing value");
});

test("an unmergeable lower prefix fails authoring validation without a defect", () => {
  const result = decodeLandofileAuthoringLayer(
    ".lando.local.yml",
    { toolingDefaults: { env: { B: "2" } } },
    { toolingDefaults: { env: ["BAD"] } },
  );
  expect(Effect.runSync(Effect.flip(result))).toMatchObject({
    _tag: "LandofileValidationError",
    file: ".lando.local.yml",
    issues: expect.arrayContaining([expect.objectContaining({ path: ["toolingDefaults", "env", 0] })]),
  });
});
