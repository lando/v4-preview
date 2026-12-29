/** Settings Lando 3 accepted and Lando 4 refuses convert to a file `lando app:config:lint` passes. */
import { expect, test } from "bun:test";
import { appConfigLint } from "@lando/engine/operations/app-config-lint";
import { layerWith as pluginRegistryLayer } from "@lando/engine/plugins/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { Effect, Layer } from "effect";
import { snapshot, withFixture } from "./translate-lando3-fixture.ts";

const catalog = Layer.merge(pluginRegistryLayer({ user: false, app: false }), BunFileSystem.layer);

const convert = async (app: string, files: Readonly<Record<string, string>> = {}) => {
  let converted = {};
  const notes: (readonly [kind: string, keyPath: string])[] = [];
  let violations: readonly unknown[] = ["not linted"];
  await withFixture(
    async ({ root, run }) => {
      const result = await Effect.runPromise(run({ write: true }));
      if (result.mode !== "write") throw new Error("Expected a write.");
      notes.push(
        ...result.diagnostics
          .filter(({ kind }) => kind !== "rewritten")
          .map(({ kind, keyPath }) => [kind, keyPath.join(".")] as const),
      );
      converted = Object(Bun.YAML.parse((await snapshot(root))[".lando.yml"] ?? ""));
      violations = (await Effect.runPromise(appConfigLint({ cwd: root }).pipe(Effect.provide(catalog))))
        .violations;
    },
    { ".lando.yml": `name: example\n${app}`, ...files },
  );
  return { converted, notes, violations };
};

const DATABASE = "services: {db: {type: 'mariadb:10.11'}}\n";
const SEARCH = "services: {search: {type: 'elasticsearch:8'";

test.each([
  ["a database", `${DATABASE}proxy: {db: ['db.example.test:3306']}\n`],
  ["a database in object form", `${DATABASE}proxy: {db: [{hostname: db.example.test, port: 3306}]}\n`],
  [
    "a recipe's database",
    "recipe: lamp\nconfig: {php: '8.3'}\nproxy: {database: ['db.example.test:3306']}\n",
  ],
])("a route to the TCP port of %s is dropped", async (_name, app) => {
  const { converted, notes, violations } = await convert(app);
  expect(violations).toEqual([]);
  expect(converted).not.toHaveProperty("proxy");
  expect(JSON.stringify(converted)).not.toContain("db.example.test");
  expect(notes).toContainEqual(["dropped", expect.stringMatching(/^proxy\.\w+\.0$/u)]);
});

test("only the route to the TCP port is dropped", async () => {
  const { converted, violations } = await convert(
    "services: {queue: {type: rabbitmq}}\nproxy: {queue: ['q.example.test:5672', 'ui.example.test:15672']}\n",
  );
  expect(violations).toEqual([]);
  expect(converted).toHaveProperty("services.queue.routes", [
    expect.objectContaining({ hostname: "ui.example.test" }),
  ]);
});

test.each([
  ["", ["http:9200"]],
  [
    ", portforward: 9201",
    [{ kind: "published", protocol: "http", port: 9200, publication: { hostPort: 9201 } }],
  ],
  [
    ", overrides: {ports: ['9200:9200', '9300:9300']}",
    [
      { kind: "published", protocol: "http", port: 9200, publication: { hostPort: 9200 } },
      { kind: "published", protocol: "tcp", port: 9300, publication: { hostPort: 9300 } },
    ],
  ],
  [
    ", overrides: {ports: ['127.0.0.1:9200:9200', {target: 9300, published: 9301, protocol: udp}]}",
    [
      {
        kind: "published",
        protocol: "http",
        port: 9200,
        publication: { hostPort: 9200, bindAddress: "127.0.0.1" },
      },
      { kind: "published", protocol: "udp", port: 9300, publication: { hostPort: 9301 } },
    ],
  ],
  // The routed port is not published at all.
  [
    ", overrides: {ports: ['9300']}",
    ["http:9200", { kind: "published", protocol: "tcp", port: 9300, publication: {} }],
  ],
])("a route to a search server that speaks HTTP on its port keeps working%s", async (extra, endpoints) => {
  const { converted, notes, violations } = await convert(
    `${SEARCH}${extra}}}\nproxy: {search: ['search.example.test:9200']}\n`,
  );
  expect(violations).toEqual([]);
  expect(converted).toHaveProperty("services.search.routes.0.endpoint", 9200);
  expect(converted).toHaveProperty("services.search.endpoints", endpoints);
  expect(converted).not.toHaveProperty("services.search.ports");
  expect(notes).toContainEqual(["generated", "proxy.search"]);
});

test.each([
  [
    "type: compose, services: {image: 'alpine:3.21', build: {context: ., dockerfile_inline: 'FROM alpine:3.21'}}",
    "services",
  ],
  ["type: compose, services: {image: 'alpine:3.21', build: .}", "services"],
  ["type: 'php:8.3', overrides: {image: 'example/php', build: {context: ./php}}", "overrides"],
])("a Compose image beside a build is dropped: %s", async (service, section) => {
  const { converted, notes, violations } = await convert(`services: {web: {${service}}}\n`, {
    Dockerfile: "FROM scratch\n",
    "php/Dockerfile": "FROM scratch\n",
  });
  expect(violations).toEqual([]);
  expect(converted).not.toHaveProperty("services.web.image");
  expect(converted).toHaveProperty("services.web.build.context");
  expect(notes).toContainEqual(["dropped", `services.web.${section}.image`]);
});

test("an image with only build hooks stays", async () => {
  const { converted } = await convert(
    "services: {web: {type: 'php:8.3', build: [echo hi], overrides: {image: 'example/php:8.3'}}}\n",
  );
  expect(converted).toHaveProperty("services.web.image", "example/php:8.3");
});

test.each([
  ["mode", "services: {web: {type: 'php:8.3', xdebug: {mode: 'off'}}}\n", "web"],
  ["text", "services: {web: {type: 'php:8.3', xdebug: 'off'}}\n", "web"],
  ["recipe config", "recipe: lamp\nconfig: {php: '8.3', xdebug: 'off'}\n", "appserver"],
])("Xdebug mode off, as %s, converts to false", async (_name, app, service) => {
  const { converted, violations } = await convert(app);
  expect(violations).toEqual([]);
  expect(converted).toHaveProperty(`services.${service}.xdebug`, false);
});

test.each([
  ["", 'recipe: lamp\nconfig: {php: "8.3"}\n'],
  [" behind nginx", 'recipe: lamp\nconfig: {php: "8.3", via: nginx}\n'],
])("a cache on the app's default address takes it from the web server%s", async (_name, config) => {
  const { converted, notes, violations } = await convert(
    `${config}services: {cache: {type: 'varnish:6'}}\nproxy: {cache: [example.lndo.site]}\n`,
  );
  expect(violations).toEqual([]);
  expect(converted).toHaveProperty("services.cache.routes.0.hostname", "example.lndo.site");
  expect(notes).toContainEqual(["needs-review", "proxy.cache"]);
});

test.each([
  ["has no check", "type: 'node:22'"],
  ["turns its check off", "type: 'php:8.3', healthcheck: false"],
])("Varnish waits only for the start of a backend that %s", async (_name, web) => {
  const { converted, violations } = await convert(
    `services: {web: {${web}}, edge: {type: 'varnish:6', backend: web}}\n`,
  );
  expect(violations).toEqual([]);
  expect(converted).toHaveProperty("services.edge.depends_on", ["web"]);
});

test.each([
  "{type: 'php:8.3', entrypoint: null, image: null, ports: null, volumes: null, healthcheck: null}",
  "{type: 'php:8.3', overrides: {entrypoint: null, command: null, ports: null}}",
  "{type: lando, api: 3, entrypoint: null, services: {image: 'nginx:1', command: nginx}}",
  "{type: compose, services: {image: 'nginx:1', command: nginx, entrypoint: null, ports: null}}",
])("a setting left empty stays unset, as in Compose: %s", async (service) => {
  const { converted, violations } = await convert(`services: {web: ${service}}\n`);
  expect(violations).toEqual([]);
  for (const key of ["entrypoint", "ports", "volumes", "readiness"])
    expect(converted).not.toHaveProperty(`services.web.${key}`);
});
