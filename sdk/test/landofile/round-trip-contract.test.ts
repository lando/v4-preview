// Round-trip contract suite for the public `@lando/sdk/landofile` surface.
// Proves `parseLandofile(emitLandofileYaml(x))` deep-equals `x` across the supported
// domain, that the rejection set fails with `LandofileEmitError` without emitting,
// that a merged `LandofileShape` fragment re-decodes after emit, and that emitted
// output is deterministic. Imports the published subpath only — no relative core
// internals — so it doubles as the surface-stability gate for plugin authors.

import { describe, expect, test } from "bun:test";
import {
  LandofileEmitError,
  emitLandofileYaml,
  emitLandofileYamlEither,
  override,
  parseLandofile,
  reset,
} from "@lando/sdk/landofile";
import { LandofileShape, ServiceName } from "@lando/sdk/schema";
import { yamlRoundTripCorpus, yamlRoundTripRecord } from "@lando/sdk/test";
import { Effect, Schema } from "effect";

const roundTrip = async (value: Record<string, unknown>): Promise<unknown> => {
  const yaml = emitLandofileYaml(value);
  return Effect.runPromise(parseLandofile({ file: ".lando.yml", content: yaml, cwd: "/tmp" }));
};

describe("@lando/sdk/landofile — round-trip law over the supported domain", () => {
  test("scalars: string, number, boolean, null", async () => {
    const value = { name: "my-app", runtime: 4, enabled: true, disabled: false, nothing: null };
    expect(await roundTrip(value)).toEqual(value);
  });

  test("quotes number-looking and reserved-word strings so they stay strings", async () => {
    const value = { version: "8.0", flag: "true", empty: "", nullish: "null" };
    expect(await roundTrip(value)).toEqual(value);
  });

  test("quotes strings with structural characters and whitespace", async () => {
    const value = { greeting: "hello world", note: "a: b", hash: "trailing # hash", lead: "- dashy" };
    expect(await roundTrip(value)).toEqual(value);
  });

  test("escapes newlines and quotes in double-quoted scalars", async () => {
    const value = { multi: "line1\nline2\ttab", quoted: 'say "hi"' };
    expect(await roundTrip(value)).toEqual(value);
  });

  test("double-quoted scalars unescape the full JSON escape set", async () => {
    // YAML document carries JSON-style escapes that the emitter may emit via JSON.stringify.
    const content = 'a: "x\\u0001y\\bz\\f/\\/"';
    const parsed = await Effect.runPromise(parseLandofile({ file: ".lando.yml", content, cwd: "/tmp" }));
    expect(parsed).toEqual({ a: "x\u0001y\bz\f//" });
  });

  test("keys outside the plain YAML set round-trip through quoting", async () => {
    const value = {
      "a:b": 2,
      "a/b": 3,
      "@lando/foo": 4,
      "": 5,
      "<<": 6,
      "0": 7,
      on: 8,
      'say"hi"': 9,
    };
    expect(await roundTrip(value)).toEqual(value);
    expect(Bun.YAML.parse(emitLandofileYaml(value))).toEqual(value);
  });

  test.each(["web service", 'say "hi"', "tab\tkey"])("rejects whitespace-bearing key %j", (key) => {
    expect(() => emitLandofileYaml({ [key]: 1 })).toThrow(LandofileEmitError);
  });

  test("nested maps", async () => {
    const value = {
      name: "app",
      services: { web: { type: "php:8.3", webroot: "web" }, db: { type: "mysql:8.0" } },
    };
    expect(await roundTrip(value)).toEqual(value);
  });

  test("service logs blocks round-trip without changing sibling fields", async () => {
    const value = {
      name: "app",
      services: {
        web: {
          type: "apache",
          environment: { FOO: "bar" },
          logs: [
            {
              id: "error",
              label: "custom error log",
              path: "/app/var/log/error.log",
              stream: "stderr",
            },
          ],
        },
      },
      tooling: { test: { service: "web", cmd: "echo ok" } },
    };

    const parsed = await roundTrip(value);
    expect(parsed).toEqual(value);
    const decoded = Schema.decodeUnknownSync(LandofileShape)(parsed, { onExcessProperty: "error" });
    const web = decoded.services?.[ServiceName.make("web")];
    if (web === undefined) throw new Error("web service missing");
    expect(web.logs?.[0]?.strategy).toBe("follow");
    expect(decoded.tooling?.test?.cmd).toBe("echo ok");
  });

  test("scalar arrays", async () => {
    const value = { name: "app", tags: ["a", "b", "c"], ports: [80, 443] };
    expect(await roundTrip(value)).toEqual(value);
  });

  test("arrays of maps", async () => {
    const value = {
      includes: [
        { source: "git@example.com", resolved: "abc", checksum: "deadbeef" },
        { source: "npm:pkg", resolved: "1.0.0", checksum: "cafef00d" },
      ],
    };
    expect(await roundTrip(value)).toEqual(value);
  });

  test("empty map and empty array round-trip as {} and []", async () => {
    const value = { name: "app", services: {}, tags: [] };
    expect(await roundTrip(value)).toEqual(value);
  });

  test("a quoted ${secret:…} reference round-trips unchanged", async () => {
    const value = {
      password: "${secret:DB_PASSWORD}",
      tooling: { migrate: { cmd: "${secret:MIGRATE_TOKEN}" } },
      args: ["${secret:TOKEN}", "literal"],
    };
    expect(await roundTrip(value)).toEqual(value);
  });
});

describe("@lando/sdk/landofile — rejection set fails with LandofileEmitError and never emits", () => {
  const expectRejected = (value: Record<string, unknown>, label: string): void => {
    test(label, () => {
      expect(() => emitLandofileYaml(value)).toThrow(LandofileEmitError);
      const result = emitLandofileYamlEither(value);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).toBeInstanceOf(LandofileEmitError);
      }
    });
  };

  expectRejected({ u: undefined }, "undefined value");
  expectRejected({ n: Number.POSITIVE_INFINITY }, "non-finite number: Infinity");
  expectRejected({ n: Number.NaN }, "non-finite number: NaN");
  expectRejected({ b: 10n }, "bigint value");
  expectRejected({ a: [[1, 2]] as unknown as ReadonlyArray<unknown> }, "nested array value");

  test("a rejected emit produces no YAML output (throwing form never returns a string)", () => {
    let emitted: string | undefined;
    try {
      emitted = emitLandofileYaml({ bad: undefined });
    } catch {
      emitted = undefined;
    }
    expect(emitted).toBeUndefined();
  });

  test("the emit error message carries the offending value path", () => {
    try {
      emitLandofileYaml({ services: { web: { bad: undefined } } });
      throw new Error("expected throw");
    } catch (error) {
      expect(error).toBeInstanceOf(LandofileEmitError);
      expect((error as LandofileEmitError).message).toContain("services.web.bad");
    }
  });
});

describe("@lando/sdk/landofile — merged fragment preview re-decodes after emit", () => {
  test("a merged LandofileShape fragment re-decodes through the published surface", async () => {
    const merged = {
      name: "translated-app",
      runtime: 4 as const,
      services: { db: { type: "mysql:8.0" }, cache: { type: "redis:7" } },
      tooling: { migrate: { service: "db", cmd: "echo migrate" } },
    };
    const yaml = emitLandofileYaml(merged);
    const parsed = await Effect.runPromise(
      parseLandofile({ file: ".lando.yml", content: yaml, cwd: "/tmp" }),
    );
    const decoded = Schema.decodeUnknownSync(LandofileShape)(parsed, { onExcessProperty: "error" });
    expect(decoded.name).toBe("translated-app");
    const db = decoded.services?.[ServiceName.make("db")];
    if (db === undefined) throw new Error("db service missing");
    expect(db.type).toBe("mysql:8.0");
    expect(decoded.tooling?.migrate?.cmd).toBe("echo migrate");
  });

  test("a translator fragment carrying a ${secret:…} reference re-decodes after emit", async () => {
    const fragment = {
      name: "secretful-app",
      runtime: 4 as const,
      services: { db: { type: "mysql:8.0" } },
      tooling: { migrate: { service: "db", cmd: "migrate --token=${secret:MIGRATE_TOKEN}" } },
    };
    const yaml = emitLandofileYaml(fragment);
    const parsed = await Effect.runPromise(
      parseLandofile({ file: ".lando.yml", content: yaml, cwd: "/tmp" }),
    );
    const decoded = Schema.decodeUnknownSync(LandofileShape)(parsed, { onExcessProperty: "error" });
    expect(decoded.tooling?.migrate?.cmd).toBe("migrate --token=${secret:MIGRATE_TOKEN}");
  });
});

describe("@lando/sdk/landofile — emitted output is deterministic for a fixed input", () => {
  test("emitting the same input twice yields byte-identical YAML", () => {
    const value = {
      name: "app",
      runtime: 4,
      services: { web: { type: "php:8.3", webroot: "web" }, db: { type: "mysql:8.0" } },
      tooling: { migrate: { service: "db", cmd: "echo migrate" } },
      tags: ["c", "a", "b"],
    };
    expect(emitLandofileYaml(value)).toBe(emitLandofileYaml(value));
  });

  test("the sortKeys form is deterministic across calls", () => {
    const value = { b: 1, a: 2, svc: { z: 1, a: 2 } };
    expect(emitLandofileYaml(value, { sortKeys: true })).toBe(emitLandofileYaml(value, { sortKeys: true }));
  });
});

test("emitted Landofile YAML round-trips through Bun.YAML.parse over the danger corpus", () => {
  // Given
  const model = { env: yamlRoundTripRecord(), list: [...yamlRoundTripCorpus] };
  // When / Then
  expect(Bun.YAML.parse(emitLandofileYaml(model))).toEqual(model);
});

test("ambiguous scalars are quoted while fixture-critical plain values stay plain", () => {
  // Given
  const model = {
    a: "True",
    b: "~",
    c: "1e5",
    d: "0x10",
    e: "+5",
    f: ".inf",
    g: "-",
    h: "foo:",
    i: "[redacted]",
    j: "8080:80",
    k: ":host",
    l: "./relative",
    m: "docker.io/library/nginx:1.27",
  };
  // When
  const text = emitLandofileYaml(model);
  // Then
  for (const line of [
    'a: "True"',
    'b: "~"',
    'c: "1e5"',
    'd: "0x10"',
    'e: "+5"',
    'f: ".inf"',
    'g: "-"',
    'h: "foo:"',
    'i: "[redacted]"',
    "j: 8080:80",
    "k: :host",
    "l: ./relative",
    "m: docker.io/library/nginx:1.27",
  ]) {
    expect(text).toContain(`${line}\n`);
  }
});

test("the Landofile subset parser still round-trips the same corpus, including control characters", async () => {
  // Given
  const model = { env: yamlRoundTripRecord(), list: [...yamlRoundTripCorpus] };
  // When
  const parsed = await roundTrip(model);
  // Then
  expect(parsed).toEqual(model);
});

describe("@lando/sdk/landofile — native merge directive round-trip", () => {
  const BRAND = Symbol.for("@lando/sdk/landofile/merge-directive");

  test("preserves directives on ordinary and first sequence-map members", async () => {
    // Given directives on a mapping member and on the first member of a list-item map.
    const value = {
      services: {
        web: {
          image: override("nginx:stable"),
          environment: { FOO: reset(), KEEP: "yes" },
          endpoints: override([
            "ui=http:80",
            { kind: "internal", name: "metrics", protocol: "tcp", port: "{{ number(env.PORT) }}" },
          ]),
          routes: [{ filters: override([{ kind: "redirect", to: "/" }]), hostname: "web.test" }],
        },
      },
    };
    // When emitted then parsed, then directive kind and payload survive.
    expect(await roundTrip(value)).toEqual(value);
  });

  test("preserves empty override payloads and nested directives", async () => {
    // Given empty collection payloads and a directive nested inside an override payload.
    const value = {
      routes: override([]),
      labels: override({}),
      environment: override({ OLD: reset(), NEW: override("new") }),
    };
    // When round-tripped, then the authored operations are unchanged.
    expect(await roundTrip(value)).toEqual(value);
  });

  test("emits native YAML tag spellings", () => {
    // Given one of each directive; when emitted.
    const yaml = emitLandofileYaml({ environment: override({ A: "a" }), image: reset() });
    // Then the text carries the native tags.
    expect(yaml).toContain("environment: !override\n");
    expect(yaml).toContain("image: !reset");
  });

  test("explicitReset writes the null a bare !reset leaves out", async () => {
    const value = { image: reset() };
    expect(emitLandofileYaml(value)).toBe("image: !reset\n");
    const yaml = emitLandofileYaml(value, { explicitReset: true });
    expect(yaml).toBe("image: !reset null\n");
    const parsed = await Effect.runPromise(
      parseLandofile({ file: ".lando.yml", content: yaml, cwd: "/tmp" }),
    );
    expect(parsed).toEqual(value);
  });

  test.each([
    ["an unrelated symbol key", { a: { [Symbol("other")]: 1 } }],
    ["a malformed directive wrapper", { a: { [BRAND]: "override" } }],
    ["an unknown directive kind", { a: { [BRAND]: "delete" } }],
  ])("still rejects %s", (_label, value) => {
    // Given a non-emittable symbol-bearing value; when emitting, then it fails closed.
    expect(() => emitLandofileYaml(value)).toThrow(LandofileEmitError);
  });

  test("still rejects a cycle through an override payload", () => {
    // Given a payload that contains itself; when emitting, then it fails closed.
    const payload: Record<string, unknown> = {};
    payload.self = payload;
    expect(() => emitLandofileYaml({ a: override(payload) })).toThrow(LandofileEmitError);
  });
});

test.each([1e-7, 1e-6, 1e20, 1e21, Number.MAX_VALUE, Number.MIN_VALUE, -0, 0.1 + 0.2])(
  "round-trips decimal %p",
  async (number) => {
    expect(await roundTrip({ number })).toEqual({ number });
  },
);

test("round-trips escaped controls and structural strings", async () => {
  const value = {
    "key\u007f\u0080": "\0\x07\b\t\n\v\f\r\x1b\u0085\u00a0\u2028\u2029\ufffe\uffff😀",
    list: ["b: c", "- b", "@x", "|2", "a,b"],
  };
  expect(await roundTrip(value)).toEqual(value);
});

test.each([{ value: "\ud800" }, { "\udc00": 1 }])("rejects malformed UTF-16", (value) => {
  expect(() => emitLandofileYaml(value)).toThrow(LandofileEmitError);
});

test("preserves the sign of negative zero", async () => {
  const result = await roundTrip({ number: -0 });
  expect(result).toEqual({ number: -0 });
  expect(Object.is(Reflect.get(Object(result), "number"), -0)).toBe(true);
});
