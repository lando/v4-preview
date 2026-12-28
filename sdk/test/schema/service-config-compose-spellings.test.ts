import { describe, expect, test } from "bun:test";
import { Predicate, Result, Schema } from "effect";

import {
  LandofileShape,
  PortablePath,
  ServiceConfig,
  ServiceConfigInput,
  ServiceDependency,
  ServiceName,
  getJsonSchema,
} from "../../src/schema/index.ts";

// The user-facing Landofile boundary decodes through LandofileShape.services
// (which wraps ServiceConfigInput -> ServiceConfig). ServiceConfig itself
// canonicalizes the per-key alternate forms for direct decoders.

const decodeService = (raw: unknown): ServiceConfig => Schema.decodeUnknownSync(ServiceConfig)(raw);

const decodeAuthored = (service: Record<string, unknown>): ServiceConfig => {
  const shape = Schema.decodeUnknownSync(LandofileShape)(
    { name: "app", services: { web: service } },
    { onExcessProperty: "error" },
  );
  const web = shape.services?.[ServiceName.make("web")];
  if (web === undefined) throw new Error("missing web service");
  return web;
};

const reservedKeyRecord = (value: unknown): Record<string, unknown> =>
  Object.fromEntries([["__proto__", value]]);

const isRecord = Predicate.isObject;

const expectReservedKeyRejection = (result: Result.Result<unknown, unknown>): void => {
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(String(result.failure)).toContain("__proto__");
};

describe("ServiceConfig compose spellings and alternate forms", () => {
  describe("environment", () => {
    test("KEY=value list form canonicalizes to a map", () => {
      expect(decodeService({ environment: ["NODE_ENV=development", "PORT=3000"] }).environment).toEqual({
        NODE_ENV: "development",
        PORT: "3000",
      });
    });

    test("map form is preserved", () => {
      expect(decodeService({ environment: { NODE_ENV: "development" } }).environment).toEqual({
        NODE_ENV: "development",
      });
    });

    test("bare list entry without '=' fails with KEY=value remediation", () => {
      const result = Schema.decodeUnknownResult(ServiceConfig)({ environment: ["NODE_ENV"] });
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(String(result.failure)).toContain("KEY=value");
      }
    });

    test("null map value fails with host-environment remediation", () => {
      const result = Schema.decodeUnknownResult(ServiceConfig)({ environment: { NODE_ENV: null } });
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(String(result.failure)).toContain("host-environment interpolation is unsupported");
      }
    });

    test.each([
      ["map", reservedKeyRecord("polluted")],
      ["list", ["__proto__=polluted"]],
    ])("reserved __proto__ key in %s form is rejected", (_form, environment) => {
      expectReservedKeyRejection(Schema.decodeUnknownResult(ServiceConfig)({ environment }));
    });
  });

  describe("labels", () => {
    test("map form canonicalizes", () => {
      expect(decodeService({ labels: { "com.example.tier": "web", ratio: 1e-7 } }).labels).toEqual({
        "com.example.tier": "web",
        ratio: "0.0000001",
      });
    });

    test("KEY=value list form canonicalizes; bare entry becomes empty string", () => {
      expect(decodeService({ labels: ["com.example.tier=web", "bare"] }).labels).toEqual({
        "com.example.tier": "web",
        bare: "",
      });
    });

    test("null map value canonicalizes to an empty string", () => {
      expect(decodeService({ labels: { "com.example.empty": null } }).labels).toEqual({
        "com.example.empty": "",
      });
    });

    test.each([
      ["map", reservedKeyRecord("polluted")],
      ["list", ["__proto__=polluted"]],
    ])("reserved __proto__ key in %s form is rejected", (_form, labels) => {
      expectReservedKeyRejection(Schema.decodeUnknownResult(ServiceConfig)({ labels }));
    });
  });

  describe("depends_on", () => {
    test("string list canonicalizes to structured entries", () => {
      expect(decodeService({ depends_on: ["database", "cache"] }).depends_on).toEqual([
        { service: "database" },
        { service: "cache" },
      ]);
    });

    test("condition-map form canonicalizes, preserving condition/required/restart", () => {
      expect(
        decodeService({
          depends_on: {
            database: { condition: "service_healthy", required: false, restart: true },
          },
        }).depends_on,
      ).toEqual([{ service: "database", condition: "service_healthy", required: false, restart: true }]);
    });

    test.each(["service_started", "service_healthy", "service_completed_successfully"] as const)(
      "condition-map accepts %s",
      (condition) => {
        expect(decodeService({ depends_on: { database: { condition } } }).depends_on).toEqual([
          { service: "database", condition },
        ]);
      },
    );

    test("condition-map rejects an entry without condition", () => {
      expect(
        Result.isFailure(Schema.decodeUnknownResult(ServiceConfig)({ depends_on: { database: {} } })),
      ).toBe(true);
    });

    test("encoding a non-bare dependency defaults its condition", () => {
      expect(
        Schema.encodeSync(ServiceConfig)({ depends_on: [{ service: "database", required: false }] }),
      ).toEqual({
        depends_on: { database: { condition: "service_started", required: false } },
      });
    });

    test("reserved __proto__ map key is rejected on decode", () => {
      expectReservedKeyRejection(
        Schema.decodeUnknownResult(ServiceConfig)({
          depends_on: reservedKeyRecord({ condition: "service_started" }),
        }),
      );
    });

    test("reserved __proto__ service is rejected on dependency-map encode", () => {
      const result = Schema.encodeResult(ServiceConfig)({
        depends_on: [{ service: "__proto__", condition: "service_healthy" }],
      });
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expect(String(result.failure)).toContain("__proto__");
    });
  });

  describe("env_file", () => {
    test("string form canonicalizes to a list", () => {
      expect(decodeService({ env_file: "./.env" }).env_file).toEqual(["./.env"]);
    });

    test("list form is preserved", () => {
      expect(decodeService({ env_file: ["./.env", "./.env.local"] }).env_file).toEqual([
        "./.env",
        "./.env.local",
      ]);
    });
  });

  test("preserves canonical ports and volumes with default decode options", () => {
    // Given
    const input: ServiceConfig = {
      ports: [{ target: 80, hostIp: "127.0.0.1", protocol: "tcp", appProtocol: "http" }],
      volumes: [
        { type: "volume", source: "data", target: "/var/lib/data", readOnly: true, subpath: "app" },
        { type: "bind", source: "./src", target: "/app", readOnly: true, createHostPath: false },
      ],
    };

    // When
    const decoded = decodeService({
      ports: [{ target: 80, host_ip: "127.0.0.1", app_protocol: "http" }],
      volumes: [
        {
          type: "volume",
          source: "data",
          target: "/var/lib/data",
          read_only: true,
          volume: { subpath: "app" },
        },
        { type: "bind", source: "./src", target: "/app", read_only: true, bind: { create_host_path: false } },
      ],
    });

    // Then
    expect(decoded).toEqual(input);
  });

  describe("Compose cross-key spellings via Landofile boundary (Lando key wins)", () => {
    test("expose is accepted through the ServiceConfigInput and ServiceConfigDecode authoring boundary", () => {
      expect(decodeAuthored({ expose: ["3000-3001", 9229] }).expose).toEqual([3000, 3001, 9229]);
    });

    test("working_dir decodes to working_dir", () => {
      expect(decodeAuthored({ working_dir: "/app" }).working_dir).toBe(PortablePath.make("/app"));
    });

    test("depends_on string-list decodes to structured depends_on", () => {
      expect(decodeAuthored({ depends_on: ["database"] }).depends_on).toEqual([{ service: "database" }]);
    });

    test("depends_on condition-map decodes and preserves condition", () => {
      expect(
        decodeAuthored({ depends_on: { database: { condition: "service_completed_successfully" } } })
          .depends_on,
      ).toEqual([{ service: "database", condition: "service_completed_successfully" }]);
    });

    test("env_file decodes to env_file", () => {
      expect(decodeAuthored({ env_file: ["./.env"] }).env_file).toEqual(["./.env"]);
    });
  });

  describe("rejected sub-forms", () => {
    test("env_file long-object form is rejected", () => {
      const result = Schema.decodeUnknownResult(ServiceConfigInput)(
        { env_file: { path: "./.env", required: false } },
        { onExcessProperty: "error" },
      );
      expect(Result.isFailure(result)).toBe(true);
    });

    test("depends_on entry extension (x-*) is rejected", () => {
      const result = Schema.decodeUnknownResult(ServiceConfigInput)(
        { depends_on: { database: { condition: "service_healthy", "x-lando": true } } },
        { onExcessProperty: "error" },
      );
      expect(Result.isFailure(result)).toBe(true);
    });
  });

  describe("ServiceDependency schema is exported and canonical", () => {
    test("decodes a full entry", () => {
      expect(
        Schema.decodeUnknownSync(ServiceDependency)({
          service: "db",
          condition: "service_healthy",
          required: true,
          restart: false,
        }),
      ).toEqual({ service: "db", condition: "service_healthy", required: true, restart: false });
    });
  });

  describe("ServiceConfigInput public schema", () => {
    test("build schema publishes the context shorthand and one object with both key families", () => {
      const schema = getJsonSchema("ServiceConfigInput");
      const definitions = isRecord(schema) && isRecord(schema.$defs) ? schema.$defs : {};
      const serviceConfigInput = definitions.ServiceConfigInput;
      const rootProperties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : undefined;
      const definitionProperties =
        isRecord(serviceConfigInput) && isRecord(serviceConfigInput.properties)
          ? serviceConfigInput.properties
          : undefined;
      const properties = rootProperties ?? definitionProperties ?? {};
      const build = properties.build;
      const branches = isRecord(build) && Array.isArray(build.anyOf) ? build.anyOf : [];
      const objectBranches = branches.filter(
        (branch): branch is Readonly<Record<string, unknown>> => isRecord(branch) && branch.type === "object",
      );
      const propertySets = objectBranches
        .map((branch) =>
          isRecord(branch.properties)
            ? Object.entries(branch.properties)
                .filter(([, field]) => !isRecord(field) || !isRecord(field.not))
                .map(([key]) => key)
                .sort()
            : [],
        )
        .sort((left, right) => left.join(",").localeCompare(right.join(",")));

      expect(branches).toHaveLength(2);
      expect(objectBranches.every((branch) => branch.additionalProperties === false)).toBe(true);
      expect(propertySets).toEqual([
        [
          "app",
          "args",
          "artifact",
          "context",
          "dockerfile",
          "dockerfile_inline",
          "prepare",
          "secrets",
          "target",
        ],
      ]);
      expect(JSON.stringify(build)).not.toContain("no_cache");
      expect(objectBranches.every((branch) => branch.patternProperties === undefined)).toBe(true);
    });

    test("contains canonical keys and Compose aliases", () => {
      const schema = getJsonSchema("ServiceConfigInput") as {
        readonly $defs?: Readonly<
          Record<string, { readonly properties?: Readonly<Record<string, unknown>> }>
        >;
        readonly properties?: Readonly<Record<string, unknown>>;
      };
      const properties = schema.properties ?? schema.$defs?.ServiceConfigInput?.properties ?? {};

      expect(Object.keys(properties)).toEqual(
        expect.arrayContaining(["working_dir", "env_file", "depends_on"]),
      );
    });

    test("preserves endpoint integer, range, and IP constraints", () => {
      const schema = JSON.stringify(getJsonSchema("ServiceConfigInput"));

      expect(schema).toContain('"type":"integer"');
      expect(schema).toContain('"minimum":1');
      expect(schema).toContain('"maximum":65535');
      expect(schema).toContain('"format":"ip"');
    });
  });
});
