import { describe, expect, test } from "bun:test";
import {
  LandofileEmitError,
  emitLandofileYaml,
  emitLandofileYamlEither,
  override,
  parseLandofile,
} from "@lando/sdk/landofile";
import { Effect } from "effect";
import { parse } from "yaml";

const roundTrip = (value: Record<string, unknown>): Promise<unknown> =>
  Effect.runPromise(parseLandofile({ file: ".lando.yml", content: emitLandofileYaml(value), cwd: "/tmp" }));

describe("Landofile serializer hardening — key canonicalization", () => {
  const keyLine = (value: Record<string, unknown>): string => emitLandofileYaml(value).trim();

  test.each(["web service", "web\tservice", "web\nservice"])("rejects whitespace in key %j", (key) => {
    expect(() => emitLandofileYaml({ [key]: 1 })).toThrow(LandofileEmitError);
  });

  test("quotes a key with a colon", () => {
    expect(keyLine({ "a:b": 1 })).toBe('"a:b": 1');
  });

  test("keeps a slash key plain, because YAML cannot re-resolve it", () => {
    expect(keyLine({ "a/b": 1 })).toBe("a/b: 1");
  });

  test("quotes a leading @ key, which YAML reserves as an indicator", () => {
    expect(keyLine({ "@lando/foo": 1 })).toBe('"@lando/foo": 1');
  });

  test("quotes an empty-string key", () => {
    expect(keyLine({ "": 1 })).toBe('"": 1');
  });

  test("quotes number-looking and reserved-word keys so they stay strings", () => {
    expect(keyLine({ "0": "z" })).toBe('"0": z');
    expect(keyLine({ on: "z" })).toBe('"on": z');
  });

  test("reparses oversized keys in block mappings and sequence items", async () => {
    const key = "É".repeat(1023);
    const value = { outer: [{ [key]: { amount: 1 }, second: true }], [key]: "value" };
    const document = emitLandofileYaml(value);
    expect(await roundTrip(value)).toEqual(value);
    expect(Bun.YAML.parse(document)).toEqual(value);
    expect(parse(document, { version: "1.1" })).toEqual(value);
    expect(parse(document)).toEqual(value);
  });

  test("keeps conforming keys with dots, dashes, underscores plain", () => {
    expect(emitLandofileYaml({ "php-7.4_x.y": 1, DB_HOST: "x" })).toContain("php-7.4_x.y: 1");
  });

  test("rejects whitespace in nested map keys too", () => {
    const value = { services: { "bad key": { type: "php" } } };
    expect(() => emitLandofileYaml(value)).toThrow(LandofileEmitError);
  });

  test("rejects whitespace in list-item map keys too", () => {
    const value = { includes: [{ "bad key": "x" }] };
    expect(() => emitLandofileYaml(value)).toThrow(LandofileEmitError);
  });

  test('a plain << stays a merge key while a quoted "<<" stays a literal key', async () => {
    const value = { services: { "<<": "literal" } };
    expect(emitLandofileYaml(value)).toContain('"<<": literal');
    expect(await roundTrip(value)).toEqual(value);
  });

  test("__proto__ round-trips as an own key instead of mutating the prototype", async () => {
    const value = { services: { ["__proto__"]: "own" } };
    const parsed = (await roundTrip(value)) as { readonly services: Record<string, unknown> };
    expect(Object.hasOwn(parsed.services, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(parsed.services)).toBe(Object.prototype);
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

describe("Landofile serializer hardening — non-emittable values", () => {
  test("rejects a Date instead of silently emitting an empty map", () => {
    expect(() => emitLandofileYaml({ d: new Date(0) })).toThrow(LandofileEmitError);
  });

  test("rejects a class instance instead of silently emitting a map", () => {
    class Foo {
      x = 1;
    }
    expect(() => emitLandofileYaml({ c: new Foo() })).toThrow(LandofileEmitError);
  });

  test("rejects a RegExp", () => {
    expect(() => emitLandofileYaml({ r: /x/u })).toThrow(LandofileEmitError);
  });

  test("rejects a Map", () => {
    expect(() => emitLandofileYaml({ m: new Map() })).toThrow(LandofileEmitError);
  });

  test("rejects undefined", () => {
    expect(() => emitLandofileYaml({ u: undefined })).toThrow(LandofileEmitError);
  });

  test("rejects a non-finite number", () => {
    expect(() => emitLandofileYaml({ n: Number.POSITIVE_INFINITY })).toThrow(LandofileEmitError);
    expect(() => emitLandofileYaml({ n: Number.NaN })).toThrow(LandofileEmitError);
  });

  test("rejects a bigint", () => {
    expect(() => emitLandofileYaml({ b: 10n })).toThrow(LandofileEmitError);
  });

  test("rejects a symbol value", () => {
    expect(() => emitLandofileYaml({ s: Symbol("x") as unknown as string })).toThrow(LandofileEmitError);
  });

  test("rejects a function value", () => {
    expect(() => emitLandofileYaml({ f: (() => 1) as unknown as string })).toThrow(LandofileEmitError);
  });

  test("rejects a nested array", () => {
    expect(() => emitLandofileYaml({ a: [[1, 2]] as unknown as ReadonlyArray<unknown> })).toThrow(
      LandofileEmitError,
    );
  });

  test("rejects a symbol-keyed object", () => {
    const obj: Record<string | symbol, unknown> = { ok: 1 };
    obj[Symbol("hidden")] = 2;
    expect(() => emitLandofileYaml(obj)).toThrow(LandofileEmitError);
  });

  test("rejects a nested object with only symbol keys instead of emitting an empty map", () => {
    const nested: Record<string | symbol, unknown> = {};
    nested[Symbol("hidden")] = 2;
    expect(() => emitLandofileYaml({ parent: nested })).toThrow(LandofileEmitError);
  });

  test("rejects a list-item object with only symbol keys instead of emitting an empty map", () => {
    const item: Record<string | symbol, unknown> = {};
    item[Symbol("hidden")] = 2;
    expect(() => emitLandofileYaml({ list: [item] })).toThrow(LandofileEmitError);
  });

  test("rejects a cyclic object without hanging", () => {
    const cyclic: Record<string, unknown> = { name: "app" };
    cyclic.self = cyclic;
    expect(() => emitLandofileYaml(cyclic)).toThrow(LandofileEmitError);
  });

  test("the Result form returns Failure for a non-emittable input", () => {
    const result = emitLandofileYamlEither({ d: new Date(0) });
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(LandofileEmitError);
    }
  });
});

describe("Landofile serializer hardening — quoted ${…} round-trips as a literal", () => {
  test("a scalar beginning with @ is quoted into valid YAML", async () => {
    // Given
    const value = { package: "@lando/recipe-drupal" };

    // When
    const yaml = emitLandofileYaml(value);

    // Then
    expect(yaml).toBe('package: "@lando/recipe-drupal"\n');
    expect(await roundTrip(value)).toEqual(value);
  });

  test("a quoted ${secret:DB_PASSWORD} round-trips unchanged", async () => {
    const value = { tooling: { migrate: { cmd: "${secret:DB_PASSWORD}" } } };
    expect(await roundTrip(value)).toEqual(value);
  });

  test("a ${secret:…} inside an array round-trips", async () => {
    const value = { args: ["${secret:TOKEN}", "literal"] };
    expect(await roundTrip(value)).toEqual(value);
  });

  test("a ${secret:…} as a top-level scalar round-trips", async () => {
    const value = { password: "${secret:DB_PASSWORD}" };
    expect(await roundTrip(value)).toEqual(value);
  });

  test("unquoted expression text stays literal in syntax-only parsing", async () => {
    const program = parseLandofile({ file: ".lando.yml", content: "x: ${VAR}\n", cwd: "/tmp" });
    expect(await Effect.runPromise(program)).toEqual({ x: "${VAR}" });
  });
});

describe("Landofile serializer hardening — sortKeys option", () => {
  test("default preserves insertion order (no behavior change)", () => {
    const yaml = emitLandofileYaml({ b: 1, a: 2, c: 3 });
    expect(yaml).toBe("b: 1\na: 2\nc: 3\n");
  });

  test("sortKeys:false is identical to the default", () => {
    expect(emitLandofileYaml({ b: 1, a: 2 }, { sortKeys: false })).toBe(emitLandofileYaml({ b: 1, a: 2 }));
  });

  test("sortKeys:true sorts top-level keys", () => {
    const yaml = emitLandofileYaml({ b: 1, a: 2, c: 3 }, { sortKeys: true });
    expect(yaml).toBe("a: 2\nb: 1\nc: 3\n");
  });

  test("sortKeys:true sorts nested map keys recursively", () => {
    const yaml = emitLandofileYaml({ svc: { z: 1, a: 2 }, name: "app" }, { sortKeys: true });
    expect(yaml).toBe("name: app\nsvc:\n  a: 2\n  z: 1\n");
  });

  test("sortKeys:true does not reorder array elements", async () => {
    const value = { tags: ["c", "a", "b"] };
    const yaml = emitLandofileYaml(value, { sortKeys: true });
    const parsed = await Effect.runPromise(
      parseLandofile({ file: ".lando.yml", content: yaml, cwd: "/tmp" }),
    );
    expect(parsed).toEqual(value);
  });

  test("sortKeys:true output still round-trips", async () => {
    const value = { name: "app", services: { web: { type: "php" }, db: { type: "mysql" } } };
    const yaml = emitLandofileYaml(value, { sortKeys: true });
    const parsed = await Effect.runPromise(
      parseLandofile({ file: ".lando.yml", content: yaml, cwd: "/tmp" }),
    );
    expect(parsed).toEqual(value);
  });

  test("sortKeys:true keeps a tooling task's flags and args in declaration order", () => {
    // Given: args without `order` are read in declaration order; flags keep the author's order too.
    const tooling = {
      deploy: {
        flags: { zone: { prompt: { message: "Zone?" } }, alpha: { boolean: true } },
        args: { target: {}, mode: {} },
        cmd: "deploy",
      },
      pinned: override({ flags: { b: {}, a: {} } }),
    };
    // When
    const yaml = emitLandofileYaml({ tooling, name: "app" }, { sortKeys: true });
    // Then: everything else is still sorted, including the keys inside each flag.
    expect(yaml).toBe(
      [
        "name: app",
        "tooling:",
        "  deploy:",
        "    args:",
        "      target: {}",
        "      mode: {}",
        "    cmd: deploy",
        "    flags:",
        "      zone:",
        "        prompt:",
        '          message: "Zone?"',
        "      alpha:",
        "        boolean: true",
        "  pinned: !override",
        "    flags:",
        "      b: {}",
        "      a: {}",
        "",
      ].join("\n"),
    );
  });

  test("emitLandofileYamlEither accepts the sortKeys option", () => {
    const result = emitLandofileYamlEither({ b: 1, a: 2 }, { sortKeys: true });
    expect(result._tag).toBe("Success");
    if (result._tag === "Success") {
      expect(result.success).toBe("a: 2\nb: 1\n");
    }
  });
});

describe("Landofile serializer hardening — list-item map keys with dots/digits round-trip", () => {
  test("a list-item map key with a leading digit and dot round-trips", async () => {
    const value = { includes: [{ "1.key": "x", other: "y" }] };
    expect(await roundTrip(value)).toEqual(value);
  });
});

describe("Landofile serializer hardening — package-map keys", () => {
  const packageMaps = {
    services: {
      appserver: { composer: { packages: { "drush/drush": "^10" } } },
      node: { globals: { "@angular/cli": "^17.0.0", "gulp-cli": "latest" } },
    },
  };

  test("emits Composer and scoped npm package keys", () => {
    expect(() => emitLandofileYaml(packageMaps)).not.toThrow();
  });

  test("package-map keys survive the Landofile parser unchanged", async () => {
    expect(await roundTrip(packageMaps)).toEqual(packageMaps);
  });

  test("emitted package maps are valid YAML for a full YAML parser", () => {
    expect(Bun.YAML.parse(emitLandofileYaml(packageMaps))).toEqual(packageMaps);
  });
});
