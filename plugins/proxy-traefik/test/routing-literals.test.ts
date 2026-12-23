import { describe, expect, test } from "bun:test";

import { type RoutePlan, ServiceName } from "@lando/sdk/schema";
import { YamlEmitError } from "@lando/sdk/yaml";
import { Schema } from "effect";
import { renderTraefikDashboardConfig } from "../src/dashboard.ts";
import { renderDynamicYaml } from "../src/dynamic-yaml.ts";

import { parseRouteFileMetadata } from "../src/route-file-metadata.ts";
import { DEFAULT_AUTHORITY_PORTS, persistedAuthorities, renderTraefikDynamicConfig } from "../src/routing.ts";
import { routeObjectName, routeOwner } from "./route-owner-fixture.ts";

const app = routeOwner("literal-test");
const router0Http = `${routeObjectName(app, 0)}-http`;
const base: RoutePlan = {
  hostname: "demo.lndo.site",
  priority: 2,
  scheme: "http",
  service: ServiceName.make("web"),
  backend: { service: ServiceName.make("web"), protocol: "http", port: 8080 },
};

test.each([
  ["backtick", "/a`b", '"/a`b"'],
  ["injection", "/x`) || Host(`other.test", '"/x`) || Host(`other.test"'],
  ["quoted injection", '/x") || Host("other.test', '"/x\\") || Host(\\"other.test"'],
  ["backslashes", '/a\\b\\"c', '"/a\\\\b\\\\\\"c"'],
  ["controls", "/\u0000\b\f\n\t\r\u007f", '"/\\u0000\\u0008\\u000c\\n\\t\\r\\u007f"'],
  ["lone surrogates", "/\ud800x\udfff", '"/�x�"'],
  ["unicode pair", "/😀", '"/😀"'],
  ["byte order mark", "/\ufeff", '"/\\ufeff"'],
])("renders %s as one interpreted PathPrefix argument in valid YAML", (_name, pathPrefix, literal) => {
  // Given
  const route = { ...base, pathPrefix };
  // When
  const parsed = Bun.YAML.parse(renderTraefikDynamicConfig([route], app));
  // Then
  expect(parsed).toHaveProperty(
    `http.routers.${router0Http}.rule`,
    `Host("demo.lndo.site") && PathPrefix(${literal})`,
  );
});

test.each([
  ["demo.lndo.site", 'Host("demo.lndo.site")'],
  ["*.API.*.SITE", 'HostRegexp("^[a-z0-9-]+\\\\.api\\\\.[a-z0-9-]+\\\\.site$")'],
])("round-trips the hostname %s through quoted rules and persisted YAML", (hostname, rule) => {
  // Given
  const route = { ...base, hostname, pathPrefix: '/a`b"\\c' };
  // When
  const yaml = renderTraefikDynamicConfig([route], app);
  // Then
  expect(Bun.YAML.parse(yaml)).toHaveProperty(
    `http.routers.${router0Http}.rule`,
    `${rule} && PathPrefix("/a\`b\\"\\\\c")`,
  );
  expect(persistedAuthorities(yaml, DEFAULT_AUTHORITY_PORTS)).toEqual([
    { scheme: "http", hostname: hostname.toLowerCase(), port: DEFAULT_AUTHORITY_PORTS.http },
  ]);
});

const RenderedConfig = Schema.Struct({
  http: Schema.Struct({
    routers: Schema.Record(Schema.String, Schema.Struct({ rule: Schema.String })),
    services: Schema.Record(
      Schema.String,
      Schema.Struct({
        loadBalancer: Schema.Struct({ servers: Schema.Array(Schema.Struct({ url: Schema.String })) }),
      }),
    ),
    middlewares: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  }),
});

const HOSTILE_VALUES = [
  "${{ github.sha }}",
  "Hello {{ name }}",
  "a{{{b}}}",
  "{{ env `SECRET` }}",
  "100% {{ off",
  "{{{{",
] as const;

describe("Traefik route-file template-literal escaping", () => {
  test.each(HOSTILE_VALUES)(
    "escapes Go template delimiters in every free-text route field and round-trips through YAML (%s)",
    (hostile) => {
      // Given
      const owner = routeOwner(`app-${hostile}`);
      const route: RoutePlan = {
        hostname: "lit.demo.lndo.site",
        scheme: "http",
        priority: 65_540,
        service: ServiceName.make("web"),
        pathPrefix: `/p/${hostile}`,
        filters: [
          { kind: "stripPrefix", prefix: `/strip/${hostile}` },
          { kind: "addPrefix", prefix: `/add/${hostile}` },
          { kind: "requestHeader", header: "X-Req", value: hostile },
          { kind: "responseHeader", header: "X-Res", value: hostile },
          { kind: "redirect", to: `https://example.test/${hostile}`, permanent: false },
        ],
        backend: { service: ServiceName.make("web"), protocol: "http", port: 8080, host: hostile },
      };

      // When
      const yaml = renderTraefikDynamicConfig([route], owner);
      const parsed = Schema.decodeUnknownSync(RenderedConfig)(Bun.YAML.parse(yaml));

      // Then
      expect(yaml).not.toContain("{{");
      expect(parseRouteFileMetadata(yaml)).toEqual({ version: 1, app: owner.id });

      const svc = routeObjectName(owner, 0);
      expect(parsed.http.routers[`${svc}-http`]?.rule).toContain(`/p/${hostile}`);
      expect(parsed.http.services[svc]?.loadBalancer.servers[0]?.url).toBe(`http://${hostile}:8080`);
      expect(parsed.http.middlewares[`${svc}-f0-stripPrefix`]).toEqual({
        stripPrefix: { prefixes: [`/strip/${hostile}`] },
      });
      expect(parsed.http.middlewares[`${svc}-f1-addPrefix`]).toEqual({
        addPrefix: { prefix: `/add/${hostile}` },
      });
      expect(parsed.http.middlewares[`${svc}-f2-requestHeader`]).toEqual({
        headers: { customRequestHeaders: { "X-Req": hostile } },
      });
      expect(parsed.http.middlewares[`${svc}-f3-responseHeader`]).toEqual({
        headers: { customResponseHeaders: { "X-Res": hostile } },
      });
      expect(parsed.http.middlewares[`${svc}-f4-redirect`]).toEqual({
        redirectRegex: { regex: "^.*$", replacement: `https://example.test/${hostile}`, permanent: false },
      });
    },
  );

  test("round-trips quotes alongside template delimiters in keys, scalars, and list items", () => {
    const literal = '"{{ quoted }}"';
    const yaml = renderDynamicYaml({ [literal]: literal, list: [literal] });
    expect(yaml).not.toContain("{{");
    expect(Bun.YAML.parse(yaml)).toEqual({ [literal]: literal, list: [literal] });
  });

  test("refuses malformed UTF-16 even when template escaping is needed", () => {
    const malformed = "{{\ud800";
    expect(() => renderDynamicYaml({ [malformed]: "value" })).toThrow(YamlEmitError);
    expect(() => renderDynamicYaml({ value: malformed })).toThrow(YamlEmitError);
  });

  test("keeps template delimiters in a dashboard rule literal", () => {
    const yaml = renderTraefikDashboardConfig("{{ dashboard }}.test");
    expect(yaml).not.toContain("{{");
    expect(Bun.YAML.parse(yaml)).toHaveProperty(
      "http.routers.dashboard.rule",
      'Host("traefik.{{ dashboard }}.test")',
    );
  });
});
