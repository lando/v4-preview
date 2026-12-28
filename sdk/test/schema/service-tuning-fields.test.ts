import { describe, expect, test } from "bun:test";
import { LandofileAuthoringFragment, ServiceConfig, validationIssuesFromCause } from "@lando/sdk/schema";
import { MysqlServiceConfig } from "@lando/sdk/schema/services/mysql";
import { PhpServiceConfig } from "@lando/sdk/schema/services/php";
import { Result, Schema } from "effect";

const strict = { onExcessProperty: "error", errors: "all" } as const;
const issues = (service: unknown) => {
  const result = Schema.decodeUnknownResult(ServiceConfig)(service, strict);
  return Result.isFailure(result) ? validationIssuesFromCause(result.failure) : [];
};
const findings = (service: unknown) => issues(service).map(({ path, reason }) => ({ path, reason }));

describe("cnf", () => {
  test("keeps flat text, number, and boolean values through a round trip", () => {
    // Given
    const input = {
      type: "mysql:8.4",
      cnf: {
        max_allowed_packet: "256M",
        "max-connections": 50,
        skip_name_resolve: true,
        sql_mode: "",
        "validate_password.policy": "LOW",
      },
    };
    // When
    const decoded = Schema.decodeUnknownSync(MysqlServiceConfig)(input, strict);
    // Then
    expect<unknown>(decoded).toEqual(input);
    expect<unknown>(
      Schema.encodeSync(ServiceConfig)(Schema.decodeUnknownSync(ServiceConfig)(input, strict)),
    ).toEqual(input);
  });

  test.each([[["a", "b"]], [null], [Number.POSITIVE_INFINITY]])("refuses the value %j", (value) => {
    // Given / When / Then
    expect(findings({ cnf: { sql_mode: value } })).toEqual([
      { path: ["cnf", "sql_mode"], reason: undefined },
    ]);
  });

  test.each(["[mysqld]", "!includedir", "sql mode", "1x"])("refuses the option name %j", (key) => {
    // Given / When / Then
    expect(findings({ cnf: { [key]: "x" } })).toEqual([{ path: ["cnf", key], reason: "settings.key" }]);
  });

  test.each(["mysqld", "server", "mariadb", "mariadbd", "mysqld-8.4"])(
    "tells the author to drop a [%s] section",
    (section) => {
      // Given / When
      const found = issues({ cnf: { [section]: { max_allowed_packet: "256M", sql_mode: "" } } });
      // Then
      expect(found).toEqual([
        expect.objectContaining({ path: ["cnf", section], reason: "settings.nested-map" }),
      ]);
      expect(found[0]?.message).toContain(`[${section}]`);
      expect(found[0]?.message).toContain("Write max_allowed_packet: <value> (and sql_mode) under cnf");
      expect(found[0]?.message).toContain(
        "lando app:config:set services.<service>.cnf.max_allowed_packet <value>",
      );
    },
  );

  test("names the dotted key when a component variable is nested", () => {
    // Given / When
    const [found] = issues({ cnf: { validate_password: { policy: "LOW" } } });
    // Then
    expect(found).toMatchObject({ path: ["cnf", "validate_password"], reason: "settings.nested-map" });
    expect(found?.message).toContain(
      `lando app:config:set 'services.<service>.cnf["validate_password.policy"]' <value>`,
    );
  });
});

describe("extensions and xhprof", () => {
  test("decode on a PHP service in authored order", () => {
    // Given
    const input = { type: "php:8.4", extensions: ["soap", "pdo_pgsql", "ext-redis"], xhprof: true };
    // When / Then
    expect<unknown>(Schema.decodeUnknownSync(PhpServiceConfig)(input, strict)).toEqual(input);
  });

  test("xhprof also takes false and trigger", () => {
    // Given / When / Then
    expect(findings({ xhprof: false })).toEqual([]);
    expect(findings({ xhprof: "trigger" })).toEqual([]);
  });

  test.each(["", "redis@6", "redis.so", "a b", "$(id)", "7zip"])("refuse the extension name %j", (name) => {
    // Given / When / Then
    expect(findings({ extensions: ["soap", name] }).map(({ path }) => path)).toEqual([["extensions", 1]]);
  });

  test("refuse a single extension name and another xhprof word", () => {
    // Given / When / Then
    expect(findings({ extensions: "soap", xhprof: "on" }).map(({ path }) => path)).toEqual([
      ["extensions"],
      ["xhprof"],
    ]);
  });
});

test("cnf, extensions, and xhprof admit authored expressions", () => {
  // Given
  const services = {
    db: { cnf: { max_allowed_packet: "{{ env.PACKET }}" } },
    web: { extensions: ["{{ env.EXTENSION }}"], xhprof: "{{ env.PROFILE == '1' }}" },
  };
  // When
  const result = Schema.decodeUnknownResult(LandofileAuthoringFragment)({ services }, strict);
  // Then
  expect(Result.isSuccess(result)).toBe(true);
});

describe("conf", () => {
  test("keeps flat text, number, and boolean values through a round trip", () => {
    // Given
    const input = {
      type: "postgres:16",
      conf: { max_connections: 50, jit: false, search_path: "", "auto_explain.log_min_duration": "250ms" },
    };
    // When / Then
    expect<unknown>(
      Schema.encodeSync(ServiceConfig)(Schema.decodeUnknownSync(ServiceConfig)(input, strict)),
    ).toEqual(input);
  });

  test("tells the author to write a list as one text value", () => {
    // Given / When
    const [found] = issues({ conf: { shared_preload_libraries: ["pg_stat_statements", "auto_explain"] } });
    // Then
    expect(found).toMatchObject({ path: ["conf", "shared_preload_libraries"] });
    expect(found?.message).toContain("comma-separated");
  });

  test.each(["max connections", "max-connections", "1x", "-c", "a=b", "a."])(
    "refuses the setting name %j",
    (key) => {
      // Given / When / Then
      expect(findings({ conf: { [key]: "x" } })).toEqual([{ path: ["conf", key], reason: "settings.key" }]);
    },
  );

  test("names the dotted key when an extension's setting is nested", () => {
    // Given / When
    const [found] = issues({ conf: { auto_explain: { log_min_duration: 0 } } });
    // Then
    expect(found).toMatchObject({ path: ["conf", "auto_explain"], reason: "settings.nested-map" });
    expect(found?.message).toContain(
      `lando app:config:set 'services.<service>.conf["auto_explain.log_min_duration"]' <value>`,
    );
  });
});
