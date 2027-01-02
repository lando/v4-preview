import { describe, expect, test } from "bun:test";
import { isPlainRecord, mergeLandofiles, validateConfigTranslateResult } from "@lando/sdk/landofile";
import { LandofileAuthoringFragment, LandofileShape } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Result, Schema } from "effect";
import { document, documentSet, fakeDecomposers } from "./fixtures/fake-decomposers.ts";
import {
  testPorts as defaultLando3Ports,
  makeTestTranslator as makeLando3ConfigTranslator,
} from "./fixtures/test-ports.ts";

const translateFiles = async (files: ReadonlyArray<readonly [string, string]>) => {
  const result = await Effect.runPromise(
    makeLando3ConfigTranslator(defaultLando3Ports()).translate(
      documentSet(files.map(([path, text]) => document(path, text))),
    ),
  );
  const fragments = result.outputs.map(({ fragment }) => {
    Schema.decodeUnknownSync(LandofileAuthoringFragment)(fragment, { onExcessProperty: "error" });
    Schema.decodeUnknownSync(LandofileShape)(fragment, { onExcessProperty: "error" });
    if (!isPlainRecord(fragment)) throw new Error("Expected a mapping fragment");
    return fragment;
  });
  for (const diagnostic of result.diagnostics) {
    expect(diagnostic.sourceId.length).toBeGreaterThan(0);
    expect(diagnostic.span?.start.line).toBeGreaterThan(0);
    expect(diagnostic.message.length).toBeGreaterThan(0);
    expect(diagnostic.remediation?.length).toBeGreaterThan(0);
  }
  return { ...result, merged: mergeLandofiles(fragments) };
};
/** Converts `proxy` in an app whose services already serve HTTP. */
const translate = (proxy: string) =>
  translateFiles([
    [
      ".lando.yml",
      `name: routes\nservices: {appserver: {type: 'node:22', port: 80}, node: {type: 'node:22', port: 80}}\nproxy: ${proxy}\n`,
    ],
  ]);
const routesOf = (fragment: unknown): Record<string, unknown> | undefined => {
  const services = isPlainRecord(fragment) && isPlainRecord(fragment.services) ? fragment.services : {};
  const routed = Object.entries(services).flatMap(([name, service]) =>
    isPlainRecord(service) && service.routes !== undefined ? [[name, service.routes] as const] : [],
  );
  return routed.length === 0 ? undefined : Object.fromEntries(routed);
};
const route = (hostname: string, extra = {}) => ({ hostname, scheme: "both", ...extra });
const strip = (prefix: string) => ({ kind: "stripPrefix", prefix });

describe("proxy lowering", () => {
  test("does not add a recipe hostname to a standalone PHP command's routes", async () => {
    const result = await translateFiles([
      [
        ".lando.yml",
        `name: demo
services: {appserver: {type: 'php:8.3', via: cli, command: 'php -S 0.0.0.0:8888'}}
proxy: {appserver: ['my.demo:8888']}
`,
      ],
    ]);
    expect(routesOf(result.merged)).toEqual({ appserver: [route("my.demo", { endpoint: 8888 })] });
  });

  test("keeps different header settings of one legacy middleware", async () => {
    const result = await translate(`{appserver: [{hostname: demo, middlewares: [
      {name: branding, key: headers.customrequestheaders.X-One, value: first},
      {name: branding, key: headers.customresponseheaders.X-Two, value: second}
    ]}]}`);
    expect(routesOf(result.merged)).toMatchObject({
      appserver: [
        route("demo", {
          filters: [
            { kind: "requestHeader", header: "X-One", value: "first" },
            { kind: "responseHeader", header: "X-Two", value: "second" },
          ],
        }),
      ],
    });
  });

  test("keeps a converted middleware's other headers when a later file reuses its name", async () => {
    const earlier = {
      services: {
        one: {
          type: "node:22",
          port: 80,
          routes: [
            route("DEMO", {
              filters: [{ kind: "requestHeader", name: "branding", header: "X-One", value: "first" }],
            }),
          ],
        },
      },
    };
    const result = await Effect.runPromise(
      makeLando3ConfigTranslator(defaultLando3Ports()).translate({
        ...documentSet([
          document(
            ".lando.local.yml",
            `proxy:
  one:
    - hostname: demo
      middlewares:
        - {name: branding, key: headers.customrequestheaders.X-Two, value: second}
        - {name: branding, key: headers.customrequestheaders.X-One, value: changed}
`,
          ),
        ]),
        currentLowerV4Fragments: [{ layerId: "canonical", fragment: earlier }],
      }),
    );
    const merged = mergeLandofiles([
      earlier,
      ...result.outputs.map(({ fragment }) => (isPlainRecord(fragment) ? fragment : {})),
    ]);
    const filters = [
      { kind: "requestHeader", name: "branding", header: "X-One", value: "changed" },
      { kind: "requestHeader", name: "branding-requestHeader-X-Two", header: "X-Two", value: "second" },
    ];
    expect(routesOf(merged)?.one).toEqual(
      ["http", "https"].map((scheme) => route("demo", { scheme, filters })),
    );
  });

  test("gives every filter a name of its own, also when a middleware already has the longer name", async () => {
    const result = await translate(`{appserver: [{hostname: demo, middlewares: [
      {name: branding-responseHeader-X-Two, key: headers.customresponseheaders.X-One, value: first},
      {name: branding, key: headers.customresponseheaders.X-Three, value: third},
      {name: branding, key: headers.customresponseheaders.X-Two, value: second}
    ]}]}`);
    const [{ filters }] = (routesOf(result.merged) as { appserver: [{ filters: { name: string }[] }] })
      .appserver;
    expect(new Set(filters.map(({ name }) => name)).size).toBe(3);
  });

  test("emits ordered objects when strings contain wildcards, ports and prefixes", async () => {
    // Given / When
    const result = await translate(
      "{appserver: [demo.lndo.site, '*-demo.lndo.site', 'a*b.demo:65535/api/', 'root.demo/'], node: ['node.demo:1']}",
    );
    // Then
    expect(routesOf(result.merged)).toEqual({
      appserver: [
        route("demo.lndo.site"),
        route("*-demo.lndo.site"),
        route("a*b.demo", { endpoint: 65535, pathPrefix: "/api", filters: [strip("/api")] }),
        route("root.demo"),
      ],
      node: [route("node.demo", { endpoint: 1 })],
    });
    expect(result.diagnostics.map(({ kind, keyPath }): unknown[] => [kind, keyPath])).toEqual([
      ...[0, 1, 2, 3].map((index) => ["rewritten", ["proxy", "appserver", index]]),
      ["rewritten", ["proxy", "node", 0]],
    ]);
  });

  test.each([
    [
      "{hostname: 'demo:80/old', port: '8080', pathname: '///new/'}",
      { endpoint: 8080, pathPrefix: "/new", filters: [strip("/new")] },
    ],
    ["{hostname: 'demo:80/old', port: 443, pathname: '/'}", { endpoint: 443 }],
    ["{hostname: 'demo:80/old'}", { endpoint: 80, pathPrefix: "/old", filters: [strip("/old")] }],
    ["{hostname: 'demo:invalid', port: 8080}", { endpoint: 8080 }],
  ])("normalizes object routes when authored as %s", async (input, expected) => {
    // Given / When
    const result = await translate(`{appserver: [${input}]}`);
    // Then
    expect(routesOf(result.merged)).toEqual({ appserver: [route("demo", expected)] });
    expect(result.diagnostics.map(({ kind }) => kind)).toEqual(["rewritten"]);
  });

  test("splits HTTP and HTTPS when supported secured middleware exists", async () => {
    // Given / When
    const result = await translate(`
  appserver:
    - hostname: demo
      pathname: /api/
      middlewares:
        - {name: tls-secured, key: Headers.CustomResponseHeaders.X-TLS, value: true}
        - {name: req, key: HEADERS.CUSTOMREQUESTHEADERS.X-Count, value: 42}
        - {name: res, key: headers.customresponseheaders.X-Text, value: '{{literal}}'}
    - last.demo`);
    // Then
    const plain = [
      strip("/api"),
      { kind: "requestHeader", name: "req", header: "X-Count", value: "42" },
      { kind: "responseHeader", name: "res", header: "X-Text", value: "{{{{literal}}" },
    ];
    expect(routesOf(result.merged)).toEqual({
      appserver: [
        { hostname: "demo", scheme: "http", pathPrefix: "/api", filters: plain },
        {
          hostname: "demo",
          scheme: "https",
          pathPrefix: "/api",
          filters: [
            ...plain,
            { kind: "responseHeader", name: "tls-secured", header: "X-TLS", value: "true" },
          ],
        },
        route("last.demo"),
      ],
    });
  });

  test.each([
    "{name: auth, key: basicauth.users, value: user}",
    "{name: auth, key: redirectscheme.scheme, value: https}",
    "{name: auth, key: stripprefix.prefixes, value: /api}",
    "{name: auth, key: ratelimit.average, value: 10}",
    "{name: auth, value: x}",
    "{key: headers.customrequestheaders.X-Test, value: x}",
    "{name: auth, key: headers.customrequestheaders.Bad_Header, value: x}",
    "{name: auth, key: headers.customresponseheaders.X-Test, value: {nested: x}}",
    "{name: auth-secured, key: basicauth.users, value: user}",
    "!load middleware.yml",
    "false",
  ])("drops only the middleware when it cannot lower %s", async (middleware) => {
    // Given / When
    const result = await translate(`{appserver: [{hostname: demo, middlewares: [${middleware}]}]}`);
    // Then
    expect(routesOf(result.merged)).toEqual({ appserver: [route("demo")] });
    const dropped = result.diagnostics.filter(({ kind }) => kind === "dropped");
    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.keyPath).toEqual(["proxy", "appserver", 0, "middlewares", 0]);
    if (middleware.includes("name: auth")) expect(dropped[0]?.message).toContain("auth");
    expect(result.diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  });

  test.each([
    "42",
    "false",
    "null",
    "[]",
    "{}",
    "!load route.yml",
    "''",
    "'-bad.demo'",
    "'bad-.demo'",
    "'bad..demo'",
    "'bad_demo'",
    "'https://demo'",
    "'demo?x'",
    "'demo/#x'",
    "'demo/a b'",
    "'demo:0'",
    "'demo:65536'",
    "'demo:1.5'",
    "'demo:abc'",
    "'demo:'",
    "'demo:80:90'",
    "{hostname: demo, port: true}",
    "{hostname: demo, port: 2.5}",
    "{hostname: demo, port: '1e2'}",
    "{hostname: demo, pathname: false}",
    "{hostname: demo, pathname: !load path.txt}",
    "'demo/{{path}}'",
    "'demo/${PATH}'",
    "'${HOST}'",
    "'{{host}}'",
    "{hostname: demo, pathname: '${PATH}'}",
  ])("omits an unsupported route when authored as %s", async (input) => {
    // Given / When
    const result = await translate(`{appserver: [${input}, good.demo]}`);
    // Then
    expect(routesOf(result.merged)).toEqual({ appserver: [route("good.demo")] });
    expect(
      result.diagnostics.filter(({ kind }) => kind === "unsupported").map(({ keyPath }) => keyPath),
    ).toEqual([["proxy", "appserver", 0]]);
  });

  test.each(["42", "'maybe'", "!load proxy.yml", "{appserver: demo}", "{appserver: !load routes.yml}"])(
    "diagnoses malformed proxy input %s",
    async (input) => {
      // Given / When
      const result = await translate(input);
      // Then
      expect(routesOf(result.merged)).toBeUndefined();
      expect(
        result.diagnostics.filter(({ kind }) => kind === "unsupported").map(({ keyPath }) => keyPath),
      ).toEqual([input.startsWith("{appserver") ? ["proxy", "appserver"] : ["proxy"]]);
    },
  );

  test.each(["OFF", "'oFf'", "false", "ON", "'oN'", "true"])(
    "lowers router switch %s without addresses or mounts",
    async (input) => {
      // Given / When
      const result = await translateFiles([[".lando.yml", `name: routes\nproxy: ${input}\n`]]);
      // Then
      const disabled = /off|false/i.test(input);
      expect(result.merged).toEqual({ name: "routes", ...(disabled ? { router: { enabled: false } } : {}) });
      expect(result.diagnostics.map(({ kind, keyPath }): unknown[] => [kind, keyPath])).toEqual([
        [disabled ? "rewritten" : "dropped", ["proxy"]],
      ]);
    },
  );

  test("writes no service for a route whose service is missing, removed, or cannot convert", async () => {
    // Given routes to a converted service, an undefined one, a removed one, and one with no Lando 4 name.
    const result = await translateFiles([
      [
        ".lando.yml",
        "name: routes\nservices: {web: {type: 'node:22'}, off: false, 'bad name': {type: 'node:22'}}\nproxy:\n  web: [web.demo]\n  ghost: [ghost.demo]\n  off: [off.demo]\n  'bad name': [bad.demo]\n",
      ],
    ]);
    // Then only the converted service gets routes, and each dropped entry is reported once.
    expect(Object.keys(result.merged.services ?? {})).toEqual(["web"]);
    expect(routesOf(result.merged)).toEqual({ web: [route("web.demo")] });
    expect(result.diagnostics.filter(({ kind }) => kind === "dropped").map(({ keyPath }) => keyPath)).toEqual(
      [
        ["services", "off"],
        ["proxy", "ghost"],
      ],
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ kind: "needs-review", keyPath: ["proxy", "off"] }),
    );
    expect(
      result.diagnostics.filter(({ kind }) => kind === "unsupported").map(({ keyPath }) => keyPath),
    ).toEqual([["services", "bad name"]]);
  });

  test("keeps a route whose service a higher layer defines", async () => {
    // Given a lower layer that only routes a service, and a higher layer that defines it.
    const result = await translateFiles([
      [".lando.upstream.yml", "proxy:\n  web: [web.demo]\n"],
      [".lando.yml", "name: routes\nservices: {web: {type: 'node:22'}}\n"],
    ]);
    // Then the route survives and nothing is reported as dropped.
    expect(routesOf(result.merged)).toEqual({ web: [route("web.demo")] });
    expect(result.diagnostics.filter(({ kind }) => kind === "dropped")).toEqual([]);
  });

  test("moves routes of Lando 3's own nginx service to the service that replaces it", async () => {
    // Given an nginx-fronted PHP service routed the way Lando 3 required, beside a service that authors the name itself.
    const result = await translateFiles([
      [
        ".lando.yml",
        "name: routes\nservices: {web: {type: 'php:8.3', via: nginx}, api: {type: 'php:8.3', via: nginx}, api_nginx: {type: 'node:22'}}\nproxy: {web_nginx: [web.demo, 'admin.demo:8080'], api_nginx: [api.demo]}\n",
      ],
    ]);
    expect(routesOf(result.merged)).toEqual({
      "web-nginx": [route("web.demo"), route("admin.demo", { endpoint: 8080 })],
      api_nginx: [route("api.demo")],
    });
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ kind: "rewritten", keyPath: ["proxy", "web_nginx"] }),
    );
  });

  test("keeps header values that Lando 4 could read as expressions", async () => {
    // Given / When
    const result = await translate(
      "{appserver: [{hostname: demo, middlewares: [{name: good, key: headers.customrequestheaders.X-Good, value: '${NAME}'}, {name: bad, key: headers.customresponseheaders.X-Bad, value: '${NAME:-fallback}'}]}]}",
    );
    // Then
    expect(routesOf(result.merged)).toEqual({
      appserver: [
        route("demo", {
          filters: [
            { kind: "requestHeader", name: "good", header: "X-Good", value: "$${NAME}" },
            { kind: "responseHeader", name: "bad", header: "X-Bad", value: "$${NAME:-fallback}" },
          ],
        }),
      ],
    });
    expect(result.diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  });

  test("merges routes by hostname and middleware by name and key when higher layers override", async () => {
    // Given
    const base =
      "services: {appserver: {type: 'node:22'}}\nproxy:\n  appserver:\n    - hostname: demo:8080/api\n      middlewares:\n        - {name: change, key: headers.customrequestheaders.X-One, value: old}\n        - {name: keep, key: headers.customrequestheaders.X-Two, value: kept}\n    - stable.demo\n";
    const overlay =
      "name: routes\nproxy:\n  appserver:\n    - hostname: demo\n      port: '8080'\n      pathname: api/\n      middlewares:\n        - {name: change, key: headers.customresponseheaders.X-New, value: new}\n        - {name: keep, key: headers.customrequestheaders.X-Two, value: newer}\n        - {name: append, key: headers.customrequestheaders.X-Three, value: added}\n    - stable.demo\n    - added.demo\n";
    // When
    const result = await translateFiles([
      [".lando.upstream.yml", base],
      [".lando.yml", overlay],
    ]);
    // Then
    expect(result.outputs.map(({ targetLayer }) => targetLayer)).toEqual(["upstream", "canonical"]);
    expect(routesOf(result.merged)).toEqual({
      appserver: [
        ...["http", "https"].map((scheme) =>
          route("demo", {
            scheme,
            endpoint: 8080,
            pathPrefix: "/api",
            filters: [
              strip("/api"),
              { kind: "requestHeader", name: "change", header: "X-One", value: "old" },
              { kind: "requestHeader", name: "keep", header: "X-Two", value: "newer" },
              { kind: "responseHeader", name: "change-responseHeader-X-New", header: "X-New", value: "new" },
              { kind: "requestHeader", name: "append", header: "X-Three", value: "added" },
            ],
          }),
        ),
        route("stable.demo"),
        route("added.demo"),
      ],
    });
    expect(result.diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  });

  test("merges a string route with an object route of the same host, port, and path", async () => {
    // Given a lower layer's string route and a higher layer's object route for that same identity.
    const result = await translateFiles([
      [
        ".lando.upstream.yml",
        "services: {appserver: {type: 'node:22'}}\nproxy:\n  appserver:\n    - demo:8080/api\n",
      ],
      [
        ".lando.yml",
        "name: routes\nproxy:\n  appserver:\n    - hostname: demo\n      port: 8080\n      pathname: /api\n      middlewares:\n        - {name: req, key: headers.customrequestheaders.X-One, value: on}\n",
      ],
    ]);
    // Then one route keeps the string route's prefix strip and the object route's header.
    expect(routesOf(result.merged)).toEqual({
      appserver: [
        route("demo", {
          endpoint: 8080,
          pathPrefix: "/api",
          filters: [strip("/api"), { kind: "requestHeader", name: "req", header: "X-One", value: "on" }],
        }),
      ].flatMap((item) => [
        { ...item, scheme: "http" },
        { ...item, scheme: "https" },
      ]),
    });
  });
});

test("updates split secured routes without relocation and still orders diagnostics for core", async () => {
  // Given two layers where the higher one overrides a middleware on a route split by scheme.
  const lower =
    "name: routes\nservices: {web: {type: 'node:22'}}\nproxy:\n  web:\n    - hostname: web.demo\n      middlewares:\n        - {name: test, key: headers.customrequestheaders.X-Test, value: kirk}\n        - {name: test-secured, key: headers.customrequestheaders.X-Ssl, value: 'on'}\n";
  const higher =
    "proxy:\n  web:\n    - hostname: web.demo\n      middlewares:\n        - {name: test, key: headers.customrequestheaders.X-Test, value: picard}\n";
  const input = documentSet([document(".lando.yml", lower), document(".lando.local.yml", higher)]);
  // When
  const result = await Effect.runPromise(makeLando3ConfigTranslator(defaultLando3Ports()).translate(input));
  // Then core accepts the result without a relocation diagnostic.
  expect(Result.isSuccess(validateConfigTranslateResult(input, result))).toBe(true);
  expect(result.diagnostics.filter(({ kind }) => kind === "needs-review")).toEqual([]);
  const merged = mergeLandofiles(
    result.outputs.map(({ fragment }) => (isPlainRecord(fragment) ? fragment : {})),
  );
  expect(routesOf(merged)).toEqual({
    web: [
      route("web.demo", {
        scheme: "http",
        filters: [{ kind: "requestHeader", name: "test", header: "X-Test", value: "picard" }],
      }),
      route("web.demo", {
        scheme: "https",
        filters: [
          { kind: "requestHeader", name: "test", header: "X-Test", value: "picard" },
          { kind: "requestHeader", name: "test-secured", header: "X-Ssl", value: "on" },
        ],
      }),
    ],
  });
});

test("lowers portless and custom Compose routes as numeric selectors without writing endpoints", async () => {
  // Given Lando 3 routes to a Compose service's container ports and a catalog service's extra port.
  const result = await translateFiles([
    [
      ".lando.yml",
      "name: routes\nservices:\n  who: {type: compose, services: {image: 'traefik/whoami:v1.10'}}\n  node: {type: 'node:22'}\nproxy:\n  who: [who.demo, 'who.demo:8080/api']\n  node: ['node.demo:3000', 'debug.demo:9229']\n",
    ],
  ]);
  // Then portless Compose routes default to endpoint 80, custom ports stay numeric, and no
  // service endpoints list is synthesized — native route derivation owns the listeners.
  const services = result.merged.services;
  expect(isPlainRecord(services) ? services.who : undefined).toMatchObject({
    type: "compose",
  });
  expect(
    isPlainRecord(services) && isPlainRecord(services.who) ? services.who.endpoints : undefined,
  ).toBeUndefined();
  expect(
    isPlainRecord(services) && isPlainRecord(services.node) ? services.node.endpoints : undefined,
  ).toBeUndefined();
  expect(routesOf(result.merged)).toEqual({
    who: [
      route("who.demo", { endpoint: 80 }),
      route("who.demo", { endpoint: 8080, pathPrefix: "/api", filters: [strip("/api")] }),
    ],
    node: [route("node.demo", { endpoint: 3000 }), route("debug.demo", { endpoint: 9229 })],
  });
  expect(
    result.diagnostics
      .filter(({ kind, keyPath }) => kind === "generated" && keyPath[0] === "proxy")
      .map(({ keyPath }) => keyPath),
  ).toEqual([["proxy", "who"]]);
});

test("leaves portless selection alone when the service already serves HTTP", async () => {
  // Given a catalog HTTP service and a recipe service that already serve HTTP, plus a custom port.
  const fake = fakeDecomposers(false, true);
  const translateRecipe = (text: string) =>
    Effect.runPromise(
      makeLando3ConfigTranslator({
        decomposers: fake.decomposers,
        redactor: createRedactor("secrets"),
      }).translate(documentSet([document(".lando.yml", text)])),
    );
  const result = await translateRecipe(
    "name: routes\nrecipe: lamp\nproxy:\n  appserver: [appserver.demo, 'extra.demo:8080']\n",
  );
  const merged = mergeLandofiles(
    result.outputs.map(({ fragment }) => (isPlainRecord(fragment) ? fragment : {})),
  );
  const appserver = isPlainRecord(merged.services) ? merged.services.appserver : undefined;
  // Then recipe endpoints are untouched and the portless route stays without an endpoint.
  expect(isPlainRecord(appserver) ? appserver.endpoints : undefined).toEqual([
    { kind: "internal", protocol: "http", port: 80 },
  ]);
  expect(routesOf(merged)).toEqual({
    appserver: [route("appserver.demo"), route("extra.demo", { endpoint: 8080 })],
  });
  expect(
    result.diagnostics.filter(({ kind, keyPath }) => kind === "generated" && keyPath[0] === "proxy"),
  ).toEqual([]);
});

test("does not rewrite an already converted recipe service when proxy only adds a custom port", async () => {
  // Given dist was already lowered and still owns the recipe service.
  const dist = {
    services: {
      appserver: {
        image: "php:8.3",
        endpoints: [{ kind: "internal", protocol: "http", port: 80 }],
      },
    },
  };
  const fake = fakeDecomposers(false, true);
  const input = documentSet([
    document(".lando.dist.yml", "name: routes\nrecipe:\n  id: lamp\n"),
    document(".lando.local.yml", "proxy:\n  appserver: ['extra.demo:8080']\nexcludes: []\n"),
  ]);
  const result = await Effect.runPromise(
    makeLando3ConfigTranslator({
      decomposers: fake.decomposers,
      redactor: createRedactor("secrets"),
    }).translate({
      ...input,
      currentLowerV4Fragments: [{ layerId: "dist", fragment: dist }],
    }),
  );
  const local = result.outputs.find(({ targetLayer }) => targetLayer === "local")?.fragment;
  const merged = mergeLandofiles([
    dist,
    ...result.outputs.map(({ fragment }) => (isPlainRecord(fragment) ? fragment : {})),
  ]);
  const appserver = isPlainRecord(merged.services) ? merged.services.appserver : undefined;
  // Then the established endpoints stay on dist and local writes only the numeric route.
  expect(dist.services.appserver.endpoints).toEqual([{ kind: "internal", protocol: "http", port: 80 }]);
  expect(isPlainRecord(appserver) ? appserver.endpoints : undefined).toEqual([
    { kind: "internal", protocol: "http", port: 80 },
  ]);
  expect(isPlainRecord(local) ? Object.keys(local.services ?? {}) : []).toEqual(["appserver"]);
  expect(routesOf(local)).toEqual({
    appserver: [route("extra.demo", { endpoint: 8080 })],
  });
});

test("drops a route to a TCP catalog port and does not invent HTTP endpoints", async () => {
  // Given a database route on its TCP port and a portless route to a type that already serves HTTP.
  const result = await translateFiles([
    [
      ".lando.yml",
      "name: routes\nservices:\n  cache: {type: 'redis:7'}\n  app: {type: 'python:3.12'}\nproxy:\n  cache: ['cache.demo:6379']\n  app: [app.demo]\n",
    ],
  ]);
  const services = result.merged.services;
  const cache = isPlainRecord(services) ? services.cache : undefined;
  const app = isPlainRecord(services) ? services.app : undefined;
  // Then redis, which never spoke HTTP, keeps neither the route nor an HTTP endpoint, and python
  // portless stays without an endpoint because the type already serves HTTP.
  expect(isPlainRecord(cache) ? cache.endpoints : undefined).toBeUndefined();
  expect(isPlainRecord(app) ? app.endpoints : undefined).toBeUndefined();
  expect(routesOf(result.merged)).toEqual({ app: [route("app.demo")] });
  expect(result.diagnostics.filter(({ kind }) => kind === "dropped")).toEqual([
    expect.objectContaining({ keyPath: ["proxy", "cache", 0] }),
  ]);
  expect(
    result.diagnostics.filter(({ kind, keyPath }) => kind === "generated" && keyPath[0] === "proxy"),
  ).toEqual([]);
});

test("preserves recipe shorthand endpoints and leaves custom routes numeric-only", async () => {
  // Given a recipe service whose only HTTP listener is authored as shorthand.
  const fake = fakeDecomposers(false, "scalar");
  const result = await Effect.runPromise(
    makeLando3ConfigTranslator({
      decomposers: fake.decomposers,
      redactor: createRedactor("secrets"),
    }).translate(
      documentSet([
        document(".lando.yml", "name: routes\nrecipe: lamp\nproxy:\n  appserver: ['extra.demo:8080']\n"),
      ]),
    ),
  );
  const merged = mergeLandofiles(
    result.outputs.map(({ fragment }) => (isPlainRecord(fragment) ? fragment : {})),
  );
  const appserver = isPlainRecord(merged.services) ? merged.services.appserver : undefined;
  // Then the recipe keeps the unnamed scalar alone and the route carries the custom port.
  expect(isPlainRecord(appserver) ? appserver.endpoints : undefined).toEqual(["http:80"]);
  expect(routesOf(merged)).toEqual({ appserver: [route("extra.demo", { endpoint: 8080 })] });
  expect(
    result.diagnostics.filter(({ kind, keyPath }) => kind === "generated" && keyPath[0] === "proxy"),
  ).toEqual([]);
});

test("does not default portless routes already covered by recipe shorthand HTTP", async () => {
  // Given a recipe service that already serves HTTP:80 as shorthand, and a portless route.
  const fake = fakeDecomposers(false, "scalar");
  const result = await Effect.runPromise(
    makeLando3ConfigTranslator({
      decomposers: fake.decomposers,
      redactor: createRedactor("secrets"),
    }).translate(
      documentSet([
        document(".lando.yml", "name: routes\nrecipe: lamp\nproxy:\n  appserver: [appserver.demo]\n"),
      ]),
    ),
  );
  const merged = mergeLandofiles(
    result.outputs.map(({ fragment }) => (isPlainRecord(fragment) ? fragment : {})),
  );
  const appserver = isPlainRecord(merged.services) ? merged.services.appserver : undefined;
  // Then the recipe keeps the shorthand alone and no default-80 generation fires.
  expect(isPlainRecord(appserver) ? appserver.endpoints : undefined).toEqual(["http:80"]);
  expect(routesOf(merged)).toEqual({ appserver: [route("appserver.demo")] });
  expect(
    result.diagnostics.filter(({ kind, keyPath }) => kind === "generated" && keyPath[0] === "proxy"),
  ).toEqual([]);
});

test("defaults portless routes to 80 when a recipe service has no HTTP listener", async () => {
  // Given a recipe service without HTTP endpoints and a portless proxy route.
  const fake = fakeDecomposers(false, false, { image: "php:8.3" });
  const result = await Effect.runPromise(
    makeLando3ConfigTranslator({
      decomposers: fake.decomposers,
      redactor: createRedactor("secrets"),
    }).translate(
      documentSet([
        document(".lando.yml", "name: routes\nrecipe: lamp\nproxy:\n  appserver: [appserver.demo]\n"),
      ]),
    ),
  );
  const merged = mergeLandofiles(
    result.outputs.map(({ fragment }) => (isPlainRecord(fragment) ? fragment : {})),
  );
  const appserver = isPlainRecord(merged.services) ? merged.services.appserver : undefined;
  // Then the route gets endpoint 80 and the service still has no endpoints list.
  expect(isPlainRecord(appserver) ? appserver.endpoints : undefined).toBeUndefined();
  expect(routesOf(merged)).toEqual({ appserver: [route("appserver.demo", { endpoint: 80 })] });
  expect(
    result.diagnostics
      .filter(({ kind, keyPath }) => kind === "generated" && keyPath[0] === "proxy")
      .map(({ keyPath }) => keyPath),
  ).toEqual([["proxy", "appserver"]]);
});

test("keeps raw ports intent and published API4 HTTP without synthesizing endpoints from proxy", async () => {
  // Given an API4 service that already publishes HTTP via ports shorthand and a Compose service with ports intent.
  const result = await translateFiles([
    [
      ".lando.yml",
      "name: routes\nservices:\n  web:\n    api: 4\n    type: lando\n    image: traefik/whoami:v1.10\n    ports: ['80/http']\n  bare:\n    type: compose\n    services: {image: 'traefik/whoami:v1.10', ports: ['8080:80']}\nproxy:\n  web: [web.demo]\n  bare: [bare.demo, 'alt.demo:8080']\n",
    ],
  ]);
  const services = result.merged.services;
  const web = isPlainRecord(services) ? services.web : undefined;
  const bare = isPlainRecord(services) ? services.bare : undefined;
  // Then API4 published HTTP stays, bare ports stay on compose, and only bare's portless route defaults to 80.
  expect(isPlainRecord(web) ? web.endpoints : undefined).toEqual([
    { kind: "published", protocol: "http", port: 80, publication: {} },
  ]);
  expect(isPlainRecord(bare) ? bare.endpoints : undefined).toBeUndefined();
  expect(routesOf(result.merged)).toEqual({
    web: [route("web.demo")],
    bare: [route("bare.demo", { endpoint: 80 }), route("alt.demo", { endpoint: 8080 })],
  });
  expect(
    result.diagnostics
      .filter(({ kind, keyPath }) => kind === "generated" && keyPath[0] === "proxy")
      .map(({ keyPath }) => keyPath),
  ).toEqual([["proxy", "bare"]]);
});

test("defaults both halves of a secured portless split when the service has no HTTP", async () => {
  // Given a Compose service with secured middleware and a portless route.
  const result = await translateFiles([
    [
      ".lando.yml",
      "name: routes\nservices:\n  who: {type: compose, services: {image: 'traefik/whoami:v1.10'}}\nproxy:\n  who:\n    - hostname: who.demo\n      middlewares:\n        - {name: tls-secured, key: headers.customresponseheaders.X-TLS, value: true}\n",
    ],
  ]);
  // Then both scheme halves receive endpoint 80 and diagnostics name each owning entry.
  expect(routesOf(result.merged)).toEqual({
    who: [
      {
        hostname: "who.demo",
        scheme: "http",
        endpoint: 80,
        filters: [],
      },
      {
        hostname: "who.demo",
        scheme: "https",
        endpoint: 80,
        filters: [{ kind: "responseHeader", name: "tls-secured", header: "X-TLS", value: "true" }],
      },
    ],
  });
  expect(
    result.diagnostics
      .filter(({ kind, keyPath }) => kind === "generated" && keyPath[0] === "proxy")
      .map(({ keyPath }) => keyPath),
  ).toEqual([["proxy", "who"]]);
  const services = result.merged.services;
  expect(
    isPlainRecord(services) && isPlainRecord(services.who) ? services.who.endpoints : undefined,
  ).toBeUndefined();
});
