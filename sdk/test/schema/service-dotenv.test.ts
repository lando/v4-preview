import { describe, expect, test } from "bun:test";
import * as SDK from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const strictDecode = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: unknown) =>
  Schema.decodeUnknownResult(schema)(input, { onExcessProperty: "error" });

describe("ServiceDotenvConfig", () => {
  test("stringifies authored scalars and keeps text as written", () => {
    const decoded = Schema.decodeUnknownSync(SDK.ServiceDotenvConfig)({
      values: { A: "1e-7", PORT: 3306, FLAG: true, SMALL: 1e-7, BIG: 1e21, ZERO: -0, HALF: 1.5 },
    });
    expect(decoded.values).toEqual({
      A: "1e-7",
      PORT: "3306",
      FLAG: "true",
      SMALL: "0.0000001",
      BIG: "1000000000000000000000",
      ZERO: "0",
      HALF: "1.5",
    });
  });

  test("requires values and rejects unknown members", () => {
    expect(strictDecode(SDK.ServiceDotenvConfig, { file: ".env" })._tag).toBe("Failure");
    expect(strictDecode(SDK.ServiceDotenvConfig, { values: {}, extra: true })._tag).toBe("Failure");
  });

  test.each(["1BAD", "A-B", "", "has space", "__proto__"])("rejects dotenv value name %j", (key) => {
    const input = JSON.parse(JSON.stringify({ values: { [key]: "value" } }));
    expect(Result.isFailure(strictDecode(SDK.ServiceDotenvConfig, input))).toBe(true);
  });

  test("rejects a tagged binding object as a value", () => {
    expect(
      Result.isFailure(
        strictDecode(SDK.ServiceDotenvConfig, {
          values: { DB_PASSWORD: { _tag: "SecretRef", reference: "DB" } },
        }),
      ),
    ).toBe(true);
  });

  test.each(["", "/abs/.env", "C:.env", "./C:.env", "config\\env", ".", "./.", "config/", "a/../b", "../x"])(
    "rejects dotenv file path %j",
    (path) => {
      expect(SDK.dotenvFilePathIssue("file", path)).toBeDefined();
      expect(Result.isFailure(strictDecode(SDK.ServiceDotenvConfig, { file: path, values: {} }))).toBe(true);
    },
  );

  test.each(["", "/abs/.env.example", "C:.env.example", "a/../b", "config\\env", "dir/"])(
    "rejects dotenv seed path %j",
    (path) => {
      expect(SDK.dotenvFilePathIssue("seed", path)).toBeDefined();
      expect(Result.isFailure(strictDecode(SDK.ServiceDotenvConfig, { seed: path, values: {} }))).toBe(true);
    },
  );

  test.each([
    [".env", ".env"],
    ["./.env", ".env"],
    ["./config//app.env", "config/app.env"],
    ["config/./app.env", "config/app.env"],
  ])("accepts and canonicalizes dotenv file path %j", (path, canonical) => {
    expect(strictDecode(SDK.ServiceDotenvConfig, { file: path, values: {} })._tag).toBe("Success");
    expect(SDK.canonicalDotenvFilePath(path)).toBe(canonical);
  });

  test("round-trips through ServiceConfig and LandofileShape with excess properties refused", () => {
    const input = {
      name: "dotenv-app",
      services: {
        appserver: {
          type: "php:8.3",
          dotenv: { file: ".env", seed: ".env.example", values: { DB_HOST: "database", PORT: 3306 } },
        },
      },
    };
    const once = Schema.decodeUnknownSync(SDK.LandofileShape)(input, { onExcessProperty: "error" });
    const encoded = Schema.encodeSync(SDK.LandofileShape)(once);
    const twice = Schema.decodeUnknownSync(SDK.LandofileShape)(encoded, { onExcessProperty: "error" });
    const dotenv = twice.services?.[SDK.ServiceName.make("appserver")]?.dotenv;
    expect(dotenv).toEqual({
      file: ".env",
      seed: ".env.example",
      values: { DB_HOST: "database", PORT: "3306" },
    });
    expect(twice).toEqual(once);
    expect(
      strictDecode(SDK.ServiceConfigInput, {
        type: "php:8.3",
        dotenv: { values: { DB_HOST: "database" } },
      })._tag,
    ).toBe("Success");
  });
});

describe("ServiceDotenvPlan", () => {
  test("decodes with and without a seed", () => {
    const base = { file: ".env", values: { DB_HOST: "database" } };
    expect(Schema.decodeUnknownSync(SDK.ServiceDotenvPlan)(base)).toEqual(base);
    expect(Schema.decodeUnknownSync(SDK.ServiceDotenvPlan)({ ...base, seed: ".env.example" })).toEqual({
      ...base,
      seed: ".env.example",
    });
  });

  test("decodes onto ServicePlan without inventing a dotenv field", () => {
    const base = {
      name: "web",
      type: "test",
      provider: "lando",
      environment: {},
      processUser: { source: "image" as const },
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata: { resolvedAt: "2026-10-21T00:00:00Z", source: ".lando.yml", runtime: 4 },
      extensions: {},
    } as const;
    const withDotenv = Schema.decodeUnknownSync(SDK.ServicePlan)({
      ...base,
      dotenv: { file: ".env", values: { DB_HOST: "database" } },
    });
    expect(withDotenv.dotenv).toEqual({ file: ".env", values: { DB_HOST: "database" } });
    const absent = Schema.decodeUnknownSync(SDK.ServicePlan)(base);
    expect(absent.dotenv).toBeUndefined();
  });
});

describe("ManagedFile ensureBlock", () => {
  test("accepts an empty opt-in and rejects an unknown member", () => {
    const file = {
      id: "lando:dotenv:.env",
      owner: "lando:dotenv",
      path: SDK.PortablePath.make(".env"),
      mode: "block",
      format: "env",
      content: { kind: "structured", data: { A: "x" } },
      marker: "dotenv",
    } as const;
    expect(Schema.decodeUnknownSync(SDK.ManagedFile)({ ...file, ensureBlock: {} })).toEqual({
      ...file,
      ensureBlock: {},
    });
    expect(
      Schema.decodeUnknownSync(SDK.ManagedFile)({
        ...file,
        ensureBlock: { seed: SDK.PortablePath.make(".env.example") },
      }),
    ).toEqual({ ...file, ensureBlock: { seed: SDK.PortablePath.make(".env.example") } });
    expect(Result.isFailure(strictDecode(SDK.ManagedFile, { ...file, ensureBlock: { extra: 1 } }))).toBe(
      true,
    );
  });
});
