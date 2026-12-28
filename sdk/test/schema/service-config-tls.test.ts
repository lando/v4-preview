import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";

import {
  LandofileShape,
  ServiceConfig,
  ServiceName,
  getJsonSchema,
  withDefaultTlsCert,
} from "../../src/schema/index.ts";

const decodeResult = (service: Readonly<Record<string, unknown>>) =>
  Schema.decodeUnknownResult(LandofileShape)(
    { name: "app", services: { web: service } },
    { onExcessProperty: "error" },
  );

const decodeAuthored = (service: Readonly<Record<string, unknown>>): ServiceConfig => {
  const web = Result.getOrThrow(decodeResult(service)).services?.[ServiceName.make("web")];
  if (web === undefined) throw new Error("missing web service");
  return web;
};

const schemaProperties = (
  name: "ServiceConfig" | "ServiceConfigInput",
): Readonly<Record<string, unknown>> => {
  const schema = getJsonSchema(name) as {
    readonly $defs?: Readonly<Record<string, { readonly properties?: Readonly<Record<string, unknown>> }>>;
    readonly properties?: Readonly<Record<string, unknown>>;
  };
  return schema.properties ?? schema.$defs?.[name]?.properties ?? {};
};

describe("service tls and outboundProxy authoring", () => {
  test.each([
    ["a generated certificate", { tls: { cert: true } }],
    ["no certificate", { tls: { cert: false } }],
    ["a custom certificate", { tls: { cert: { file: "./certs/web.crt", key: "./certs/web.key" } } }],
    ["trusted CAs only", { tls: { ca: { certs: ["./corp.pem", "./team.pem"] } } }],
    ["a CA opt-out only", { tls: { ca: { inherit: false } } }],
    ["a proxy opt-in only", { outboundProxy: { inherit: true } }],
    [
      "every setting together",
      {
        tls: { cert: true, ca: { certs: ["./corp.pem"], inherit: false } },
        outboundProxy: { inherit: true },
      },
    ],
  ])("%s decodes to what was written and stays stable", (_name, service) => {
    const once = decodeAuthored(service);

    expect(once).toEqual(service);
    expect(Schema.decodeUnknownSync(ServiceConfig)(once, { onExcessProperty: "error" })).toEqual(once);
  });

  test("a trusted CA keeps the provenance of an import reference", () => {
    const imported = {
      _tag: "ImportRef",
      value: "-----BEGIN CERTIFICATE-----\ncorp\n-----END CERTIFICATE-----\n",
      path: "./certs/corp.pem",
      basename: "corp.pem",
      checksum: "a".repeat(64),
      layer: "canonical",
    } as const;

    expect(decodeAuthored({ tls: { ca: { certs: [imported] } } }).tls?.ca?.certs).toEqual([imported]);
  });

  test.each([
    ["a shorthand boolean", { tls: true }],
    ["a bare certificate path", { tls: { cert: "./web.crt" } }],
    ["a certificate without a key", { tls: { cert: { file: "./web.crt" } } }],
    ["a key without a certificate", { tls: { cert: { key: "./web.key" } } }],
    ["the old certificate field", { tls: { cert: { cert: "./web.crt", key: "./web.key" } } }],
    ["a CA list directly under ca", { tls: { ca: ["./corp.pem"] } }],
    ["a scalar CA", { tls: { ca: { certs: "./corp.pem" } } }],
    ["an unknown tls field", { tls: { certs: ["./corp.pem"] } }],
    ["an unknown outboundProxy field", { outboundProxy: { http: "http://proxy.test" } }],
  ])("rejects %s", (_name, service) => {
    expect(Result.isFailure(decodeResult(service))).toBe(true);
  });

  test.each(["ServiceConfig", "ServiceConfigInput"] as const)(
    "%s JSON Schema publishes both keys",
    (name) => {
      const properties = schemaProperties(name);
      const tls = JSON.stringify(properties.tls);

      expect(tls).toContain('"required":["file","key"]');
      expect(tls).toContain('"inherit"');
      expect(tls).toContain('"acceptsImportRef":true');
      expect(JSON.stringify(properties.outboundProxy)).toContain('"inherit"');
      expect(properties).not.toHaveProperty("certs");
      expect(properties).not.toHaveProperty("security");
    },
  );
});

describe("withDefaultTlsCert", () => {
  const ca = { certs: ["./corp.pem"], inherit: false };

  test("turns the certificate on without losing the app's trusted CAs", () => {
    expect(withDefaultTlsCert({ tls: { ca } })).toEqual({ tls: { ca, cert: true } });
    expect(withDefaultTlsCert({})).toEqual({ tls: { cert: true } });
  });

  test.each([[false], [{ file: "./web.crt", key: "./web.key" }]])("keeps the app's own cert %j", (cert) => {
    expect(withDefaultTlsCert({ tls: { cert, ca } })).toEqual({ tls: { cert, ca } });
  });
});
