/** What a Lando 3 file leaves out stays what Lando 3 ran. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeConfigTranslators } from "@lando/lando3";
import { loadLandofileLayers } from "@lando/landofile/service";
import { isPlainRecord } from "@lando/sdk/landofile";
import { type ConfigTranslateOutput, ConfigTranslateSourceId } from "@lando/sdk/schema";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, Result } from "effect";
import { DEFAULT_PHP_VERSION } from "../../src/recipes/builtin/source-php.ts";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";
import {
  convertedFileName,
  emitConverted,
  legacyDocumentSet,
  makeCorpusHarness,
} from "./lando3-corpus-fixture.ts";

type Files = Readonly<Record<string, string>>;
type Mapping = Readonly<Record<string, unknown>>;
const mapping = (value: unknown): Mapping => (isPlainRecord(value) ? value : {});

const loader = makeConfigTranslators(await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {})).get(
  "lando3",
);
if (loader === undefined) throw new Error("Missing production lando3 translator");
const translator = await loader();

let root = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando3-defaults-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

/** The routes of each service that has any. */
const routesOf = (services: Mapping): Mapping =>
  Object.fromEntries(
    Object.entries(services).flatMap(([name, value]) => {
      const { routes } = mapping(value);
      return routes === undefined ? [] : [[name, routes]];
    }),
  );
/** Convert Lando 3 files over ones that are already Lando 4, and load the app the two make. */
const convert = async (files: Files, established: readonly ConfigTranslateOutput[] = []) => {
  const texts = (outputs: readonly ConfigTranslateOutput[], marker: Mapping = {}): Files =>
    Object.fromEntries(
      outputs.map(({ targetLayer, fragment }) => [
        convertedFileName(targetLayer),
        Result.getOrThrow(emitConverted({ ...marker, ...mapping(fragment) })),
      ]),
    );
  const { outputs, diagnostics } = await Effect.runPromise(
    translator.translate({
      ...legacyDocumentSet(
        // Without a recipe, only the marker tells a converted file from one Lando 3 could read.
        Object.entries({ ...texts(established, { lando: "^4" }), ...files }).map(([name, text]) => ({
          sourceId: name,
          name,
          bytes: new TextEncoder().encode(text),
        })),
      ),
      // Naming the files, as `--file` does, converts one that Lando 4 can read as it is.
      ...(established.length === 0
        ? {}
        : {
            mode: "single-layer" as const,
            selectedSourceIds: Object.keys(files).map((name) => ConfigTranslateSourceId.make(name)),
          }),
      currentLowerV4Fragments: established.map(({ targetLayer, fragment }) => ({
        layerId: targetLayer,
        fragment,
      })),
    }),
  );
  const app = await mkdtemp(join(root, "app-"));
  await Promise.all(
    Object.entries(texts([...established, ...outputs])).map(([name, text]) =>
      Bun.write(join(app, name), text),
    ),
  );
  const { document } = await Effect.runPromise(loadLandofileLayers(app, join(app, ".lando.yml")));
  const notes = diagnostics.map(({ message }) => message);
  return { outputs, diagnostics, notes, document, services: mapping(document.services) };
};
const service = async (
  text: string,
  name = "db",
): Promise<Mapping & { readonly notes: readonly string[] }> => {
  const { services, diagnostics } = await convert({ ".lando.yml": `name: app\n${text}\n` });
  return { ...mapping(services[name]), notes: diagnostics.map(({ kind, message }) => `${kind}: ${message}`) };
};
const established = (fragment: ConfigTranslateOutput["fragment"]): readonly ConfigTranslateOutput[] => [
  { targetLayer: "canonical", sourceIds: [ConfigTranslateSourceId.make(".lando.yml")], fragment },
];

test.each([
  ["mysql:8.0", { user: "mysql", password: "mysql", database: "database" }],
  ["mariadb:11.4", { user: "mariadb", password: "mariadb", database: "database" }],
  ["postgres:16", { user: "postgres", database: "database" }],
  ["mssql", { password: "he11oTHERE" }],
])("%s keeps the login its Lando 3 type gave it", async (type, creds) => {
  expect(await service(`services: {db: {type: "${type}"}}`)).toMatchObject({ creds });
});

test("postgres still takes connections without a password, unless the app sets one", async () => {
  expect(await service("services: {db: {type: postgres:16}}")).toMatchObject({
    environment: { POSTGRES_HOST_AUTH_METHOD: "trust" },
  });
  const own = await service(
    "services: {db: {type: postgres:16, overrides: {environment: {POSTGRES_PASSWORD: mine}}}}",
  );
  expect(own).toMatchObject({ environment: { POSTGRES_PASSWORD: "mine" } });
  expect(own).not.toHaveProperty("environment.POSTGRES_HOST_AUTH_METHOD");
});

test("mongodb gets no invented login, and the note says what the app needs", async () => {
  const db = await service("services: {db: {type: mongodb:7}}");
  expect(db).not.toHaveProperty("creds");
  expect(db.notes).toContain(
    "needs-review: Lando 3 ran db without a login. Lando 4 always gives MongoDB one.",
  );
});

test.each([
  ["lamp", "lamp"],
  ["lemp", "lemp"],
  ["laravel", "laravel"],
  ["symfony", "symfony"],
  ["wordpress", "wordpress"],
  ["joomla", "joomla"],
  ["backdrop", "backdrop"],
  ["drupal", "drupal"],
  ["drupal7", "drupal7"],
  ["drupal10", "drupal10"],
  ["drupal11", "drupal11"],
])("recipe: %s keeps its own name as the database login", async (recipe, name) => {
  const { creds, notes } = await service(`recipe: ${recipe}`, "database");
  expect(creds).toEqual({ user: name, password: name, database: name });
  expect(notes.filter((note) => note.includes("login"))).toEqual([
    "needs-review: Kept the login Lando 3 gave database where this app sets none. Its root user had no password in Lando 3, and has the password lando in Lando 4.",
  ]);
});

test.each([
  ["creds: {user: me}", { user: "me", password: "lamp", database: "lamp" }],
  ["creds: {password: secret, database: shop}", { user: "lamp", password: "secret", database: "shop" }],
  ["overrides: {environment: {MYSQL_USER: me}}", { password: "lamp", database: "lamp" }],
])("what the app sets wins, field by field: %s", async (own, creds) => {
  expect(await service(`recipe: lamp\nservices: {database: {${own}}}`, "database")).toMatchObject({ creds });
});

test("a second database in a recipe app keeps its own type's login", async () => {
  expect(await service("recipe: lamp\nservices: {db: {type: mariadb:11.4}}")).toMatchObject({
    creds: { user: "mariadb", password: "mariadb", database: "database" },
  });
});

test("a database whose type a higher file changes has the login of the type that wins", async () => {
  const files = {
    ".lando.yml": "name: app\nservices: {db: {type: mysql:8.0}}\n",
    ".lando.local.yml": "services: {db: {type: postgres:16}}\n",
  };
  const expected = {
    creds: { user: "postgres", database: "database" },
    environment: { POSTGRES_HOST_AUTH_METHOD: "trust" },
  };
  const together = await convert(files);
  expect(together.services.db).toMatchObject(expected);
  expect(together.services.db).not.toHaveProperty("creds.password");
  const first = await convert({ ".lando.yml": files[".lando.yml"] });
  const later = await convert({ ".lando.local.yml": files[".lando.local.yml"] }, first.outputs);
  expect(later.services.db).toEqual(together.services.db);
});

test("a Lando 4 file below keeps its login, or its lack of one", async () => {
  for (const creds of [undefined, { user: "theirs", password: "secret" }]) {
    const db = { type: "mysql:8.0", ...(creds === undefined ? {} : { creds }) };
    const { services, diagnostics } = await convert(
      { ".lando.local.yml": "services: {db: {overrides: {environment: {A: b}}}}\n" },
      established({ name: "app", lando: "^4", services: { db } }),
    );
    expect(services.db).toEqual({ ...db, environment: { A: "b" } });
    expect(diagnostics.filter(({ message }) => message.includes("login"))).toEqual([]);
  }
});

test.each([
  ["database: {type: mysql:8.0}, admin: {type: phpmyadmin:5.2}", "lando"],
  ["db: {type: mariadb:11.4}, admin: {type: phpmyadmin:5.2, hosts: [db]}", "lando"],
  [
    "db: {type: mysql:8.0, overrides: {environment: {MYSQL_ROOT_PASSWORD: root}}}, admin: {type: phpmyadmin:5.2, hosts: [db]}",
    "root",
  ],
])("phpMyAdmin still signs in as root: %s", async (services, password) => {
  expect(await service(`services: {${services}}`, "admin")).toMatchObject({
    creds: { user: "root", password },
  });
});

test("phpMyAdmin without hosts finds the app's own database, whatever its name", async () => {
  // Lando 3 sent it to a service called database.
  const text = "services: {db: {type: mysql:8.0}, admin: {type: phpmyadmin:5}}";
  expect(await service(text, "admin")).not.toHaveProperty("creds");
  expect(await service("services: {admin: {type: phpmyadmin:5, hosts: [elsewhere]}}", "admin")).toMatchObject(
    {
      creds: { user: "root", password: "" },
    },
  );
});

test.each([
  ["mysql:8.0", 3306],
  ["postgres:16", 5432],
  ["apache", 80],
  ["redis:7", 6379],
])("%s publishes portforward beside its other ports", async (type, port) => {
  const text = `services: {db: {type: "${type}", portforward: 3307, overrides: {ports: ["33060:33060"]}}}`;
  expect((await service(text)).ports).toEqual([
    { target: port, published: 3307, protocol: "tcp" },
    { target: 33060, published: 33060, protocol: "tcp" },
  ]);
});

test("notes tell what the last file leaves, not each step on the way", async () => {
  const node = 'services: {n: {type: "node:24", command: node x}}\n';
  const { notes, services } = await convert({
    ".lando.yml": `name: app\nproxy: {n: ["n.lndo.site:4000"]}\n${node}`,
    ".lando.local.yml": 'proxy: {n: ["m.lndo.site"]}\n',
  });
  expect(services.n).toMatchObject({ port: 80 });
  expect(notes.filter((note) => note.includes("Set port"))).toEqual([
    expect.stringContaining("Set port 80 on n"),
  ]);
  const event = await convert({
    ".lando.yml": "name: app\nrecipe: lamp\nevents: {pre-db-import: [echo hi]}\n",
    ".lando.local.yml": "tooling: {db-import: {service: database, cmd: echo x}}\n",
  });
  expect(event.notes.filter((note) => note.includes("pre-db-import"))).toEqual([
    expect.stringContaining("runs around the db-import tooling task"),
  ]);
});

test("a mail server tells every service it names, under its Lando 4 name", async () => {
  const mail = { MAIL_HOST: "mail", MAIL_PORT: "1025" };
  const mean = await convert({
    ".lando.yml": "name: app\nrecipe: mean\nservices: {mail: {type: mailpit, mailFrom: [appserver]}}\n",
  });
  expect(mean.services).toMatchObject({ api: { environment: mail }, mail: { mailFrom: false } });
  const mixed =
    "web: {type: 'php:8.3'}, app: {type: 'node:24'}, mail: {type: mailpit, mailFrom: [web, app, gone]}";
  const { services } = await convert({ ".lando.yml": `name: app\nservices: {${mixed}}\n` });
  expect(services).toMatchObject({
    web: { environment: mail },
    app: { environment: mail },
    mail: { mailFrom: ["web"] },
  });
});

test("a later route or port keeps what an earlier file publishes on the same server", async () => {
  const search = (settings: string) => `name: app\nservices: {s: {type: "elasticsearch:8"${settings}}}\n`;
  const published = (port: number, protocol: string) => ({
    kind: "published",
    port,
    protocol,
    publication: { hostPort: port },
  });
  const both = await convert({
    ".lando.yml": search(', overrides: {ports: ["9200:9200", "9300:9300"]}'),
  });
  const route = 'proxy: {s: ["s.lndo.site:9200"]}\n';
  for (const later of [route, `${route}services: {s: {portforward: true}}\n`])
    expect((await convert({ ".lando.local.yml": later }, both.outputs)).services.s).toMatchObject({
      endpoints: [published(9200, "http"), published(9300, "tcp")],
    });
  const routed = await convert({ ".lando.yml": `${search("")}${route}` });
  const { services } = await convert(
    { ".lando.local.yml": 'services: {s: {overrides: {ports: ["9300:9300"]}}}\n' },
    routed.outputs,
  );
  expect(services.s).toMatchObject({
    endpoints: [{ kind: "internal", port: 9200, protocol: "http" }, published(9300, "tcp")],
  });
});

const LAMP = "recipe: lamp\n";
test("a local database image over a converted app leaves no recipe setting Lando 3 wrote", async () => {
  const { outputs } = await convert({ ".lando.yml": `name: app\n${LAMP}` });
  const local = "config: {database: mongodb}\nservices: {database: {overrides: {image: 'my/mongo:1'}}}\n";
  const { fragment } = (await convert({ ".lando.local.yml": local }, outputs)).outputs[0] ?? {};
  expect(Object.keys(fragment ?? {})).toEqual(["services"]);
  expect(fragment).toMatchObject({ services: { database: { type: "mongodb", image: "my/mongo:1" } } });
});
test.each([
  [LAMP, "appserver: {overrides: {image: 'my/image:1'}}", { appserver: { allowOverride: undefined } }],
  [LAMP, "appserver: {type: 'node:24'}", { appserver: { allowOverride: undefined, port: 80 } }],
  [
    LAMP,
    "database: {overrides: {environment: {MYSQL_USER: me, MYSQL_PASSWORD: secret}}}",
    { database: { creds: { database: "lamp" } } },
  ],
  [
    `${LAMP}services: {database: {creds: {user: bob}}}`,
    "database: {type: 'postgres:16'}",
    {
      database: { creds: { user: "postgres", database: "lamp" }, ports: [{ target: 5432, protocol: "tcp" }] },
    },
  ],
  [
    LAMP,
    "database: {type: 'mongo:7.0'}",
    { database: { creds: undefined, ports: [{ target: 27017, protocol: "tcp" }] } },
  ],
  [
    "recipe: mean\n",
    "database: {type: 'mysql:8.0'}",
    {
      database: {
        creds: { user: "mean", password: "mean", database: "mean" },
        ports: [{ target: 3306, protocol: "tcp" }],
      },
    },
  ],
  [
    "services: {appserver: {type: 'php:8.3'}, mail: {type: mailpit}}",
    "mail: {port: 2525}",
    { appserver: { environment: { MAIL_HOST: "mail", MAIL_PORT: "2525" } } },
  ],
])("a default follows a later file: %s then %s", async (below, change, expected) => {
  const files = { ".lando.yml": `name: app\n${below}\n` };
  const { outputs } = await convert(files);
  const { services } = await convert({ ".lando.local.yml": `services: {${change}}\n` }, outputs);
  for (const [name, settings] of Object.entries(expected))
    for (const [key, value] of Object.entries(settings)) expect(mapping(services[name])[key]).toEqual(value);
});

test("the settings a recipe generates follow a recipe app's login", async () => {
  expect(await service("recipe: backdrop", "appserver")).toMatchObject({
    environment: { BACKDROP_SETTINGS: expect.stringContaining("services.database.creds.user") },
  });
});

const web = (settings: string, rest = "") =>
  service(`services: {web: {type: "node:24"${settings}}}\n${rest}`, "web");
const RUN = ", command: node server.js";
test.each([
  ["a portless route", "", "proxy: {web: [x.lndo.site]}", 80],
  ["portforward", ", portforward: true", "", 80],
  ["routes that disagree", RUN, 'proxy: {web: [x.lndo.site, "y.lndo.site:3001"]}', 80],
  ["a route to one other port", RUN, 'proxy: {web: ["x.lndo.site:3001"]}', 3001],
  ["published port 80", ', overrides: {ports: ["8080:80"]}', "", 80],
  [
    "a route to 80 and a published port",
    ', overrides: {ports: ["8080:3001"]}',
    "proxy: {web: [x.lndo.site]}",
    80,
  ],
  [
    "a route to one port beside a published debugger",
    ', overrides: {ports: ["9229:9229"]}',
    'proxy: {web: ["x.lndo.site:3001"]}',
    3001,
  ],
  ["its own port", ", port: 4000", "proxy: {web: [x.lndo.site]}", 4000],
])("a service reached by %s listens where Lando 3 reached it", async (_name, settings, proxy, port) => {
  const { port: written, notes } = await web(settings, proxy);
  expect(written).toBe(port);
  expect(notes.filter((note) => note.startsWith("generated: Set port"))).toHaveLength(port === 4000 ? 0 : 1);
});

test.each([
  ["overrides: {depends_on: [web]}", 80],
  ["overrides: {depends_on: {web: {condition: service_started}}}", 80],
  ["overrides: {environment: {API: 'http://web/api'}}", 80],
  ["overrides: {environment: {API: 'http://web:80'}}", 80],
  ["overrides: {environment: {API: 'http://web:3001'}}", undefined],
  ["overrides: {environment: {API: 'http://webby'}}", undefined],
])("a service another one uses listens on port 80: %s", async (other, port) => {
  const { port: written } = await service(
    `services: {web: {type: "node:24"${RUN}}, app: {type: "php:8.3", ${other}}}`,
    "web",
  );
  expect(written).toBe(port);
});

test.each([
  ["nothing", RUN],
  ["only a published port", `${RUN}, overrides: {ports: ["9229:9229"]}`],
  ["only Lando 4's own port", `${RUN}, overrides: {ports: ["3000:3000"]}`],
])("a service that runs a command keeps the app's own port when %s reaches it", async (_name, settings) => {
  const web24 = await web(settings);
  expect(web24).not.toHaveProperty("port");
  expect(web24.notes.filter((note) => note.includes("Set port"))).toEqual([]);
});

test.each(["python:3.12", "ruby:3.3", "go:1.26", "dotnet:8.0"])("%s listens on port 80 too", async (type) => {
  expect(
    await service(`services: {web: {type: "${type}", command: serve, portforward: true}}`, "web"),
  ).toMatchObject({ port: 80, ports: [{ target: 80 }] });
});

test("a service that only idles, or already runs on Lando 4's port, needs nothing", async () => {
  expect(await web("")).toMatchObject({ type: "node:24", notes: [] });
  expect(await web("")).not.toHaveProperty("port");
  expect(await web(RUN, 'proxy: {web: ["x.lndo.site:3000"]}')).not.toHaveProperty("port");
});

test("PORT moves a service unless something reached another port", async () => {
  const env = ', overrides: {environment: {PORT: "3001"}}';
  expect(await web(RUN + env)).toMatchObject({ port: 3001 });
  expect(await web(RUN + env, "proxy: {web: [x.lndo.site]}")).toMatchObject({ port: 80 });
  expect(await web(RUN + env, 'proxy: {web: ["x.lndo.site:3001"]}')).toMatchObject({ port: 3001 });
  expect(await web(env)).toMatchObject({ port: 3001 });
});

test("the port is noted once, however many files change the service", async () => {
  const { diagnostics } = await convert({
    ".lando.yml": `name: app\nservices: {web: {type: "node:24"${RUN}}}\nproxy: {web: [x.lndo.site]}\n`,
    ".lando.local.yml": "services: {web: {overrides: {environment: {A: b}}}}\n",
  });
  expect(diagnostics.filter(({ message }) => message.startsWith("Set port"))).toHaveLength(1);
});

const php = (settings: string) => service(`services: {web: {type: "php:8.3"${settings}}}`, "web");

test("PHP gets no settings, and a memory limit the app set by Lando 3's variable gets a note", async () => {
  const plain = await php("");
  expect(plain).not.toHaveProperty("ini");
  expect(plain.notes).not.toContainEqual(expect.stringContaining("memory"));
  const limited = await php(", overrides: {environment: {PHP_MEMORY_LIMIT: 2G}}");
  expect(limited).not.toHaveProperty("ini");
  expect(limited.notes).toContainEqual(expect.stringContaining("PHP_MEMORY_LIMIT on web"));
  const { diagnostics } = await convert({
    ".lando.yml":
      'name: app\nservices: {web: {type: "php:8.3", overrides: {environment: {PHP_MEMORY_LIMIT: 2G}}}}\n',
  });
  expect(diagnostics.find(({ message }) => message.includes("PHP_MEMORY_LIMIT"))?.keyPath).toEqual([
    "services",
    "web",
    "overrides",
    "environment",
  ]);
});

test("a PATH a Lando 4 file sets stays", async () => {
  const web = { type: "php:8.3", environment: { PATH: "/mine" } };
  const { services } = await convert(
    { ".lando.local.yml": "tooling: {phpunit: {service: web}}\n" },
    established({ name: "app", lando: "^4", services: { web } }),
  );
  expect(services.web).toEqual(web);
});

const systemPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
test.each([
  [
    'type: "php:8.3"',
    "image: acme/php:1",
    `/app/vendor/bin:/app/bin:${systemPath}:/var/www/.composer/vendor/bin`,
  ],
  ['type: "node:22"', "build: ./node", `/app/node_modules/.bin:/var/www/.npm-global/bin:${systemPath}`],
])(
  "a later custom image gets the same PATH in separate and combined conversion: %s",
  async (type, own, path) => {
    const base = { ".lando.yml": `name: app\nservices: {web: {${type}}}\n` };
    const local = { ".lando.local.yml": `services: {web: {overrides: {${own}}}}\n` };
    const first = await convert(base);
    const separate = await convert(local, first.outputs);
    const together = await convert({ ...base, ...local });
    expect(separate.services.web).toEqual(together.services.web);
    expect(separate.services.web).toHaveProperty("environment.PATH", path);
  },
);

test("an app's own PHP settings file decides, also over an app that is already Lando 4", async () => {
  const own = "config: {php: my.ini}";
  const first = await php(`, ${own}`);
  expect(first).toMatchObject({ environment: { PHP_MEMORY_LIMIT: "1G" } });
  expect(first).not.toHaveProperty("ini");
  const theirs = established({
    name: "app",
    lando: "^4",
    services: { web: { type: "php:8.3", ini: { memory_limit: "3G" } } },
  });
  const kept = await convert({ ".lando.local.yml": `services: {web: {${own}}}\n` }, theirs);
  expect(kept.services.web).toMatchObject({ ini: { memory_limit: "3G" } });
  expect(kept.diagnostics.map(({ message }) => message)).toContainEqual(
    expect.stringContaining("services.web.ini, which win over"),
  );
});

test("a later file's other type leaves the settings file of the old one behind", async () => {
  const main = 'name: app\nservices: {web: {type: "php:8.3", config: {php: my.ini}}}\n';
  const base = await convert({ ".lando.yml": main });
  for (const [service, configFiles] of [
    ["type: node:22", undefined],
    ['type: "mysql:8.0", config: {database: my.cnf}', { server: "my.cnf" }],
  ] as const) {
    const local = `services: {web: {${service}}}\n`;
    const later = await convert({ ".lando.local.yml": local }, base.outputs);
    const whole = await convert({ ".lando.yml": main, ".lando.local.yml": local });
    for (const { services } of [later, whole]) expect(mapping(services.web).configFiles).toEqual(configFiles);
  }
});

test("a later file's own image takes the app's PHP settings file as a mount", async () => {
  const main = 'name: app\nservices: {web: {type: "php:8.3", config: {php: my.ini}}}\n';
  const local = "services: {web: {overrides: {image: acme/php:1}}}\n";
  const base = await convert({ ".lando.yml": main });
  expect(base.services.web).toMatchObject({ configFiles: { php: "my.ini" } });
  const later = await convert({ ".lando.local.yml": local }, base.outputs);
  const both = await convert({ ".lando.yml": main, ".lando.local.yml": local });
  const other = "services: {web: {config: {php: other.ini}, overrides: {image: acme/php:1}}}\n";
  const replaced = await convert({ ".lando.local.yml": other }, base.outputs);
  expect(replaced.services.web).toMatchObject({ mounts: [{ source: "other.ini" }] });
  for (const { services } of [later, both]) {
    expect(services.web).toMatchObject({ image: "acme/php:1", mounts: [{ source: "my.ini" }] });
    expect(services.web).not.toHaveProperty("configFiles");
  }
});

test.each([
  ["", [{ target: 3306, protocol: "tcp" }]],
  ["services: {database: {portforward: false}}", undefined],
  ["services: {database: {portforward: 13306}}", [{ target: 3306, published: 13306, protocol: "tcp" }]],
  ["config: {database: 'postgres:16'}", [{ target: 5432, protocol: "tcp" }]],
])("a recipe's database is published as it was in Lando 3: %s", async (settings, ports) => {
  const { ports: published } = await service(`recipe: laravel\n${settings}`, "database");
  expect(published).toEqual(ports);
});

// Lando 3 ran the newest Composer 2 on these PHP versions, so a new Lando 4 default needs a decision here.
test.each(["lamp", "laravel", "symfony", "drupal11"])(
  "a %s app that names no Composer keeps Lando 3's",
  async (recipe) => {
    const { services } = await convert({ ".lando.yml": `name: app\nrecipe: ${recipe}\n` });
    expect(services.appserver).toHaveProperty("composer", "2");
  },
);

test.each([
  ["php", "php:8.1", "PHP 7.4 to 8.1"],
  ["node", "node:22", "Node.js 14 to 22"],
  ["python", "python:3.11", "Python 3.7 to 3.11"],
  ["ruby", "ruby:3.3", "Ruby 2.7 to 3.3"],
  ["mysql", "mysql:8.0", "MySQL 5.7 to 8.0"],
  ["tomcat", "tomcat:9", "Tomcat 8 to 9"],
])("type: %s without a version moves to %s and says so", async (type, converted, change) => {
  const { services, diagnostics } = await convert({
    ".lando.yml": `name: app\nservices: {web: {type: ${type}}}\n`,
  });
  expect(services.web).toHaveProperty("type", converted);
  const notes = diagnostics
    .filter(({ message, compatibility }) => compatibility === undefined && message.includes("version"))
    .map(({ kind, message }) => `${kind}: ${message}`);
  expect(notes).toEqual([
    `needs-review: Lando 4 doesn't have every version this app ran in Lando 3, so these change: ${change}.`,
  ]);
});

test("one note names every version an app's services move to, whichever file has them", async () => {
  const { diagnostics } = await convert({
    ".lando.yml": "name: app\nrecipe: lamp\nservices: {worker: {type: php}, js: {type: node}}\n",
    ".lando.local.yml": "services: {db: {type: postgres}}\n",
  });
  const about = diagnostics.filter(
    ({ message, compatibility }) => compatibility === undefined && message.includes("version"),
  );
  expect(about.map(({ message }) => message)).toEqual([
    "Lando 4 doesn't have every version this app ran in Lando 3, so these change: PHP 7.4 to 8.1, MySQL 5.7 to 8.0, Node.js 14 to 22, and PostgreSQL 10 to 15.",
  ]);
  for (const setting of [
    "recipe.options.php",
    "services.worker.type",
    "services.js.type",
    "services.db.type",
  ])
    expect(about[0]?.remediation).toContain(setting);
});

test.each([
  ["8.2.10", [".lando.yml"]],
  ["8.2.11", [".lando.yml", ".lando.local.yml"]],
])(
  "a recipe's PHP patch narrowing is noted once per change when the local file asks for %s",
  async (php, sources) => {
    const { diagnostics } = await convert({
      ".lando.yml": "name: app\nrecipe: lamp\nconfig: {php: '8.2.10', database: 'mysql:8.0'}\n",
      ".lando.local.yml": `config: {php: '${php}'}\n`,
    });
    const reviews = diagnostics.filter(
      ({ kind, keyPath, compatibility }) =>
        kind === "needs-review" && compatibility === undefined && keyPath.join(".") === "config.php",
    );
    expect(reviews.map(({ sourceId }) => String(sourceId))).toEqual(sources);
  },
);

/** What Lando 3 ran for a database that names no version: its own default, or the one a recipe's config read. */
const BARE = { mysql: "5.7", mariadb: "10.3", postgres: "10", mongodb: "4.2" };
const BARE_CONFIG = { lamp: BARE, drupal11: { ...BARE, mysql: "8.0", mariadb: "10.6", postgres: "16" } };
const NAMED = { mysql: "8.0", mariadb: "11.4", postgres: "16", mongodb: "7" };
const FAMILIES = ["mysql", "mariadb", "postgres", "mongodb"] as const;
test.each(
  ([undefined, "lamp", "drupal11"] as const).flatMap((recipe) =>
    (["config", "services"] as const)
      .filter((section) => section === "services" || recipe !== undefined)
      .flatMap((section) =>
        FAMILIES.flatMap((family) =>
          [family, `${family}:${NAMED[family]}`].flatMap((type) =>
            [false, true].map((isLater) => ({ recipe, section, family, type, isLater })),
          ),
        ),
      ),
  ),
)(
  "a database's version change is reported once: $recipe, $section, $type, over a converted file: $isLater",
  async ({ recipe, section, family, type, isLater }) => {
    const base = `name: app\n${recipe === undefined ? "" : `recipe: ${recipe}\n`}`;
    const own =
      section === "config" ? `config: {database: "${type}"}\n` : `services: {database: {type: "${type}"}}\n`;
    const other = "services: {other: {type: 'redis:7'}}\n";
    const { diagnostics, services } = isLater
      ? await convert({ ".lando.local.yml": own }, (await convert({ ".lando.yml": base + other })).outputs)
      : await convert({ ".lando.yml": base + own });
    const [id, now = "?"] = String(mapping(services.database).type).split(":");
    expect(id).toBe(family);
    const from =
      type !== family
        ? NAMED[family]
        : section === "config" && recipe !== undefined
          ? BARE_CONFIG[recipe][family]
          : BARE[family];
    const changes = diagnostics.flatMap(({ message }) =>
      [...message.matchAll(/(?:MySQL|MariaDB|PostgreSQL|MongoDB) \S+ to [\d.]*\d/gu)].map(([text]) => text),
    );
    expect(changes).toEqual(
      from === now
        ? []
        : [expect.stringMatching(new RegExp(` ${RegExp.escape(from)} to ${RegExp.escape(now)}$`, "u"))],
    );
  },
);

test.each([
  ["image: 'my/image:1'", "node:22", "mysql:8.0", false],
  ["overrides: {image: 'my/image:1'}", "node:lts", "mysql", true],
  ["overrides: {build: ./docker}", "node:lts", "mysql", true],
] as const)(
  "only an image the builder read decides the version: %s",
  async (own, node, mysql, allReadImage) => {
    for (const [type, converted] of [
      // Lando 4 has no php type without a version, and reads project files for a bare node one.
      ["php", `php:${DEFAULT_PHP_VERSION}`],
      ["node", node],
      ["mysql", mysql],
    ]) {
      // With excludes, no file here is one that Lando 4 could read as it is.
      const { type: written, notes } = await service(
        `services: {web: {type: ${type}, ${own}}}\nexcludes: []`,
        "web",
      );
      expect(written).toBe(converted);
      const versionNotes = notes.filter((note) => /version|Lando 3 used/u.test(note));
      if (allReadImage || type === "php") expect(versionNotes).toEqual([]);
      else
        expect(versionNotes).toEqual([
          expect.stringContaining(type === "node" ? "Node.js 14 to 22" : "MySQL 5.7 to 8.0"),
        ]);
    }
  },
);

test.each(["laravel", "symfony", "drupal11"])(
  "%s keeps its database option on the software of the app's own image",
  async (recipe) => {
    const { document, notes } = await convert({
      ".lando.yml": `name: app\nrecipe: ${recipe}\nconfig: {database: postgres}\nservices: {database: {overrides: {image: "my/postgres:16"}}}\n`,
    });
    expect(mapping(mapping(document.recipe).options).database).toMatch(/^postgres:/u);
    expect(mapping(document.services).database).toMatchObject({ type: "postgres", image: "my/postgres:16" });
    expect(notes.filter((note) => note.includes("PostgreSQL"))).toEqual([]);
  },
);

test.each([
  ["false", undefined],
  ["true", [{ target: 3306, published: 3307, protocol: "tcp" }]],
  ["3308", [{ target: 3306, published: 3308, protocol: "tcp" }]],
])("portforward: %s over a converted file that picked a host port", async (value, ports) => {
  const first = await convert({
    ".lando.yml": 'name: app\nservices: {db: {type: "mysql:8.0", portforward: 3307}}\n',
  });
  const { services, notes } = await convert(
    { ".lando.local.yml": `services: {db: {portforward: ${value}}}\n` },
    first.outputs,
  );
  expect(mapping(services.db).ports).toEqual(ports);
  expect(notes.some((note) => note.includes("keeps that host port"))).toBe(value === "true");
});

test("a webroot that already names the app folder stays, also without the mount", async () => {
  expect(await php(", webroot: /app/web, app_mount: false")).toMatchObject({ webroot: "/app/web" });
  expect(await php(", webroot: /app, app_mount: false")).toMatchObject({ webroot: "/app" });
});

test("a variable inside another one's default stays text, and says so", async () => {
  const web = await php(', overrides: {environment: {A: "${X:-${Y}}"}}');
  expect(web).toMatchObject({ environment: { A: "${X:-${Y}}" } });
  expect(web.notes).toContainEqual(expect.stringContaining("needs-review: Lando 3 filled in ${X:-${Y}}"));
  expect(web.notes).not.toContainEqual(expect.stringContaining("from env"));
});

test("a settings file in an earlier file still reads PHP_MEMORY_LIMIT", async () => {
  const files = {
    ".lando.yml": 'name: app\nservices: {web: {type: "php:8.3", config: {php: my.ini}}}\n',
    ".lando.local.yml": "services: {web: {overrides: {environment: {PHP_MEMORY_LIMIT: 2G}}}}\n",
  };
  const { ".lando.yml": base, ".lando.local.yml": local } = files;
  const first = await convert({ ".lando.yml": base });
  for (const { notes, services } of [
    await convert(files),
    await convert({ ".lando.local.yml": local }, first.outputs),
  ]) {
    expect(services.web).toMatchObject({ environment: { PHP_MEMORY_LIMIT: "2G" } });
    expect(notes.filter((note) => note.includes("PHP_MEMORY_LIMIT"))).toEqual([]);
  }
});

test("a database without a recipe is published only when asked", async () => {
  expect(await service('services: {database: {type: "mysql:8.0"}}', "database")).not.toHaveProperty("ports");
});

test.each([
  ["laravel", "php"],
  ["symfony", "php"],
  ["wordpress", "php"],
  ["drupal11", "php"],
  ["lamp", "php"],
  ["mean", "yarn"],
])("recipe: %s keeps lando %s", async (recipe, task) => {
  const { outputs } = await convert({ ".lando.yml": `name: app\nrecipe: ${recipe}\n` });
  expect(outputs[0]?.fragment).toHaveProperty(
    ["tooling", task, "service"],
    recipe === "mean" ? "api" : "appserver",
  );
  const off = await convert({ ".lando.yml": `name: app\nrecipe: ${recipe}\ntooling: {${task}: false}\n` });
  expect(off.outputs[0]?.fragment).toHaveProperty(["tooling", task], false);
});

test("lando yarn needs no Yarn in the image, which Node.js 26 leaves out", async () => {
  const { document } = await convert({ ".lando.yml": "name: app\nrecipe: mean\n" });
  expect(document).toHaveProperty("tooling.yarn.cmd", "npx --yes yarn");
});

/** Drupal 7 to 10 convert to the lamp recipe, because the Lando 4 Drupal recipe starts at 11. */
test.each(["drupal7", "drupal9", "drupal10"])("%s runs the project's own Drush", async (recipe) => {
  const { document } = await convert({ ".lando.yml": `name: app\nrecipe: ${recipe}\n` });
  expect(document).toMatchObject({
    recipe: { id: "lamp" },
    tooling: { drush: { service: "appserver", cmd: [":drupal-local", "drush"], wrapper: true } },
  });
  for (const own of ["false", "{service: appserver, cmd: drush --root=/app/web}"]) {
    const { outputs } = await convert({
      ".lando.yml": `name: app\nrecipe: ${recipe}\ntooling: {drush: ${own}}\n`,
    });
    expect(JSON.stringify(outputs[0]?.fragment)).not.toContain(":drupal-local");
  }
});

test("a Drupal 7 app's own web server files are mounted for Apache, and get a note each with nginx", async () => {
  const files = "config: {vhosts: site.conf, server: server.conf}";
  const apache = await convert({ ".lando.yml": `name: app\nrecipe: drupal7\nconfig: {${files}}\n` });
  expect(apache.services.appserver).toMatchObject({
    mounts: [{ source: "site.conf", target: "/etc/apache2/sites-enabled/000-default.conf" }],
    tls: { cert: false },
  });
  const nginx = await convert({
    ".lando.yml": `name: app\nrecipe: drupal7\nconfig: {via: nginx, ${files}}\n`,
  });
  expect(JSON.stringify(nginx.services)).not.toContain(".conf");
  for (const key of ["vhosts", "server"])
    expect(nginx.diagnostics.filter(({ keyPath }) => keyPath.join(".") === `config.config.${key}`)).toEqual([
      expect.objectContaining({
        kind: "needs-review",
        message: expect.stringContaining("isn't mounted"),
        remediation: expect.stringContaining("appserver-nginx"),
      }),
    ]);
});

test("only an app that had Lando 3's own Drush hears about it, once, with the version it used", async () => {
  const about = async (text: string) =>
    (await convert({ ".lando.yml": `name: app\n${text}\n` })).diagnostics.filter(({ message }) =>
      message.includes("Drush"),
    );
  expect(await about("recipe: drupal7")).toEqual([
    expect.objectContaining({
      kind: "needs-review",
      remediation: expect.stringContaining("lando composer require --no-security-blocking drush/drush:~8.5"),
    }),
  ]);
  // Composer refuses what Drush 10 and older need, and most releases before 8.5 don't run on PHP 8.
  for (const [version, command] of [
    ["8", "--no-security-blocking drush/drush:~8.5"],
    ["8.0.5", "--no-security-blocking drush/drush:~8.5"],
    ["~8.0.0", "--no-security-blocking drush/drush:~8.5"],
    ["7.*", "--no-security-blocking drush/drush:~8.5"],
    ["true", "--no-security-blocking drush/drush:~8.5"],
    ["^10", '--no-security-blocking "drush/drush:^10"'],
    ["^12", '"drush/drush:^12"'],
    ["12.5.3", "drush/drush:12.5.3"],
  ])
    expect(await about(`recipe: drupal7\nconfig: {drush: ${version}}`)).toEqual([
      expect.objectContaining({
        kind: "dropped",
        keyPath: ["config", "drush"],
        remediation: expect.stringContaining(`lando composer require ${command}`),
      }),
    ]);
  // A drupal8 app converts only after its upgrade, and Drush 8 doesn't run on Drupal 9.
  for (const version of ["8", "8.4.12", "^10"])
    expect(await about(`recipe: drupal8\nconfig: {php: "8.1", drush: ${version}}`)).toEqual([
      expect.objectContaining({
        kind: "dropped",
        remediation: expect.stringContaining("lando composer require drush/drush."),
      }),
    ]);
  expect(await about("recipe: drupal7\nconfig: {drush: false}")).toEqual([
    expect.objectContaining({ kind: "dropped", message: expect.stringContaining("nothing is lost") }),
  ]);
  for (const recipe of ["drupal9", "drupal10", "drupal11"])
    expect(await about(`recipe: ${recipe}`)).toEqual([]);
});

test.each([
  ["drupal7", "7.92"],
  ["drupal9", "9.4"],
])("%s says which release its new PHP version needs, unless the app picked one", async (recipe, release) => {
  const remediations = async (config: string) =>
    (await convert({ ".lando.yml": `name: app\nrecipe: ${recipe}\n${config}` })).diagnostics
      .map(({ remediation }) => remediation ?? "")
      .filter((text) => text.includes(release));
  expect(await remediations("")).toHaveLength(1);
  expect(await remediations('config: {php: "8.1"}\n')).toEqual([]);
});

test("a later file over a converted Drupal app still means what it did in Lando 3", async () => {
  const first = await convert({ ".lando.yml": "name: app\nrecipe: drupal10\n" });
  const local = await convert(
    {
      ".lando.local.yml":
        "recipe: drupal10\nconfig: {drush_uri: 'https://a.test', drush: 12}\nservices: {database: {type: postgres}}\n",
    },
    first.outputs,
  );
  expect(local.services).toMatchObject({
    appserver: { environment: { DRUSH_OPTIONS_URI: "https://a.test" } },
    database: { creds: { user: "postgres", database: "drupal10" } },
  });
  expect(local.document).toHaveProperty("tooling.drush.cmd", [":drupal-local", "drush"]);
  expect(local.notes).toContainEqual(
    expect.stringContaining("drupal10 recipe did nothing with config.drush"),
  );
});

const OWN_LOGIN = "services: {database: {creds: {user: me, password: secret, database: shop}}}\n";
const OWN_DRUSH = "tooling: {drush: {service: appserver, cmd: drush --root=/app/web}}\n";

test.each([
  ["an app with its own login", OWN_LOGIN],
  ["an app with its own login and Drush task", `${OWN_LOGIN}${OWN_DRUSH}`],
])(
  "a later file means what it did in Lando 3 over %s, whether or not it names the recipe",
  async (_, own) => {
    for (const recipe of ["drupal7", "drupal9", "drupal10"]) {
      const base = { ".lando.yml": `name: app\nrecipe: ${recipe}\n${own}` };
      const { outputs, document } = await convert(base);
      for (const naming of ["", `recipe: ${recipe}\n`]) {
        const later = {
          ".lando.local.yml": `${naming}config: {drush_uri: "https://a.test", drush: 8.4.12}\n`,
        };
        const local = await convert(later, outputs);
        expect(local.services).toHaveProperty("appserver.environment.DRUSH_OPTIONS_URI", "https://a.test");
        expect(local.document).toHaveProperty("tooling.drush", mapping(document.tooling).drush);
        expect(local.services.database).toEqual(mapping(document.services).database);
        const about = local.diagnostics.filter(({ keyPath }) => keyPath[1] === "drush");
        expect(about).toHaveLength(1);
        if (naming === "" || recipe === "drupal7")
          expect(about).toEqual([
            expect.objectContaining({
              message: expect.stringContaining("the project's own, vendor/bin/drush"),
            }),
          ]);
        expect(local.document).toEqual((await convert({ ...base, ...later })).document);
      }
    }
  },
);

test("a later file can name another recipe that Lando 4 runs as lamp", async () => {
  for (const [below, above] of [
    ["drupal9", "drupal10"],
    ["lamp", "drupal10"],
    ["drupal10", "lamp"],
  ] as const) {
    const base = { ".lando.yml": `name: app\nrecipe: ${below}\n` };
    const local = { ".lando.local.yml": `recipe: ${above}\n` };
    const together = await convert({ ...base, ...local });
    const later = await convert(local, (await convert(base)).outputs);
    expect(together.services.database).toMatchObject({
      creds: { user: above, password: above, database: above },
    });
    expect(later.services.database).toEqual(together.services.database);
    expect(later.document.tooling).toEqual(together.document.tooling);
    expect(mapping(later.document.tooling).drush === undefined).toBe(above === "lamp");
    const about = later.notes.filter((note) => note.includes("stays"));
    expect(about).toEqual([]);
    expect(later.document).toEqual(together.document);
  }
});

test("a later file hears which PHP stays only if the newly named recipe would run another version", async () => {
  for (const drush of [OWN_DRUSH, "tooling: {drush: false}\n"]) {
    const { outputs } = await convert({ ".lando.yml": `name: app\nrecipe: lamp\n${OWN_LOGIN}${drush}` });
    const stays = async (recipe: string) =>
      (await convert({ ".lando.local.yml": `recipe: ${recipe}\n` }, outputs)).diagnostics.filter(
        ({ kind, message }) => kind === "unsupported" || message.includes("stays"),
      );
    for (const recipe of ["lamp", "drupal7", "drupal10"]) expect(await stays(recipe)).toEqual([]);
    expect(await stays("drupal8")).toEqual([
      expect.objectContaining({
        kind: "needs-review",
        message: expect.stringContaining("PHP 8.1, which stays"),
      }),
    ]);
  }
});

test("a later file keeps the Drush task the app has, and can still ask for Drupal 8", async () => {
  const lamp = await convert({ ".lando.yml": `name: app\nrecipe: lamp\n${OWN_DRUSH}` });
  const local = await convert({ ".lando.local.yml": "recipe: drupal10\n" }, lamp.outputs);
  expect(local.document).toHaveProperty("tooling.drush", mapping(lamp.document.tooling).drush);
  expect(local.notes).not.toContainEqual(expect.stringContaining("tooling.drush"));
  const none = await convert({ ".lando.yml": "name: app\nrecipe: drupal10\ntooling: {drush: false}\n" });
  const again = await convert({ ".lando.local.yml": "recipe: drupal10\n" }, none.outputs);
  expect(mapping(again.document.tooling).drush).toEqual(mapping(none.document.tooling).drush);
  const eight = (text: string) => convert({ ".lando.local.yml": `recipe: drupal8\n${text}` }, lamp.outputs);
  expect((await eight("")).diagnostics).toContainEqual(expect.objectContaining({ kind: "unsupported" }));
  expect((await eight('config: {php: "8.1"}\n')).services.appserver).toHaveProperty("type", "php:8.1");
});

test.each([
  { database: "drupal10", password: "lamp", user: "lamp" },
  { user: "lamp", password: "lamp", database: "drupal10" },
])("a lamp app stays one when its database is called drupal10, in any order", async (creds) => {
  const { fragment } = (await convert({ ".lando.yml": "name: app\nrecipe: lamp\n" })).outputs[0] ?? {};
  const services = mapping(mapping(fragment).services);
  const local = await convert(
    { ".lando.local.yml": "config: {drush_uri: 'https://a.test'}\n" },
    established({
      ...mapping(fragment),
      services: { ...services, database: { ...mapping(services.database), creds } },
    }),
  );
  expect(local.notes).toContainEqual(
    expect.stringContaining("lamp recipe did nothing with config.drush_uri"),
  );
});

test("a lamp app with its own login gets no Drush task for a database called drupal10", async () => {
  const base = {
    ".lando.yml":
      "name: app\nrecipe: lamp\nservices: {database: {creds: {user: me, password: pass, database: drupal10}}}\n",
  };
  const local = { ".lando.local.yml": "config: {xdebug: true}\n" };
  const { document } = await convert(local, (await convert(base)).outputs);
  expect(document).not.toHaveProperty("tooling.drush");
  expect(document).toEqual((await convert({ ...base, ...local })).document);
});

test("only another Lando 4 recipe is a change a converted app can't make", async () => {
  for (const [below, above, id, php] of [
    ["drupal10", "drupal11", "drupal", "8.3"],
    ["drupal11", "drupal10", "lamp", "8.1"],
  ] as const) {
    const base = { ".lando.yml": `name: app\nrecipe: ${below}\n` };
    const local = { ".lando.local.yml": `recipe: ${above}\n` };
    const { document, services } = await convert({ ...base, ...local });
    expect(document).toMatchObject({ recipe: { id, options: { php } } });
    expect(services.database).toMatchObject({ creds: { user: above, password: above, database: above } });
    await expect(convert(local, (await convert(base)).outputs)).rejects.toThrow(
      `can't switch the app from the ${below === "drupal11" ? "drupal" : below} recipe to ${id === "drupal" ? "drupal" : above}`,
    );
  }
});

/** Every build step of an app, whichever options are on. */
const buildSteps = (value: unknown): readonly unknown[] =>
  isPlainRecord(value)
    ? Object.entries(value).flatMap(([key, item]) =>
        key === "build" ? Object.values(mapping(item)).flat() : buildSteps(item),
      )
    : Array.isArray(value)
      ? value.flatMap(buildSteps)
      : [];

test.each([
  "lamp",
  "lemp",
  "laravel",
  "symfony",
  "wordpress",
  "backdrop",
  "joomla",
  "drupal7",
  "drupal10",
  "drupal11",
  "mean",
])("recipe: %s never creates a project, also after an option changes", async (recipe) => {
  const files = { ".lando.yml": `name: app\nrecipe: ${recipe}\n` };
  const first = await convert(files);
  const later = await convert({ ".lando.local.yml": "config: {xdebug: true}\n" }, first.outputs);
  for (const { outputs } of [first, later])
    expect(outputs.flatMap(({ fragment }) => buildSteps(fragment))).toEqual([]);
});

test("an app keeps its own build steps beside the one that goes", async () => {
  const { build } = await service(
    "recipe: drupal11\nservices: {appserver: {build: [composer install]}}",
    "appserver",
  );
  expect(build).toEqual({ prepare: [{ run: "composer install" }] });
});

test.each([
  ["true", true, 0],
  ["off", false, 0],
  ["'false'", false, 0],
  ["''", false, 0],
  ["0", false, 0],
  ["'debug, develop'", "debug,develop", 0],
  ["'off,debug'", "debug", 0],
  // Lando 3 joined a list with commas.
  ["[debug, develop]", "debug,develop", 0],
  // Xdebug had no such mode, so it was off.
  ["'true'", false, 1],
  ["1", false, 1],
  ["'debug,nope'", "debug", 1],
])("xdebug: %s runs what Lando 3 ran", async (value, expected, reviews) => {
  const { xdebug, notes } = await php(`, xdebug: ${value}`);
  expect(xdebug).toBe(expected);
  expect(notes.filter((note) => note.includes("to Xdebug"))).toHaveLength(reviews);
});

test("a tool the app told Lando 3 not to install is not missed", async () => {
  const { diagnostics } = await convert({
    ".lando.yml": "name: app\nrecipe: backdrop\nconfig: {backdrush: false, bee: false, drush: false}\n",
  });
  const dropped = diagnostics.filter(({ kind }) => kind === "dropped").map(({ message }) => message);
  expect(dropped).toHaveLength(3);
  for (const message of dropped) expect(message).toContain("not to install");
});

test("app_mount: true over a file that turns the mount off is a setting like any other", async () => {
  const { diagnostics, services } = await convert({
    ".lando.yml": 'name: app\nservices: {web: {type: "node:24", app_mount: disabled}}\n',
    ".lando.local.yml": "services: {web: {app_mount: true}}\n",
  });
  expect(mapping(services.web).appMount).not.toBe(false);
  expect(diagnostics.map(({ message }) => message).filter((message) => message.includes("no rule"))).toEqual(
    [],
  );
});

const moved = "now answers the app's default address";
test("the default address of an app behind nginx is no news", async () => {
  const { services, diagnostics } = await convert({
    ".lando.yml":
      "name: app\nrecipe: lamp\nconfig: {via: nginx}\nproxy: {appserver_nginx: [app.lndo.site]}\n",
  });
  expect(services.appserver).not.toHaveProperty("routes");
  expect(mapping(services["appserver-nginx"]).routes).toEqual([
    { hostname: "{{ app.name }}.{{ router.defaultDomain }}" },
    { hostname: "app.lndo.site", scheme: "both" },
  ]);
  expect(diagnostics.filter(({ message }) => message.includes(moved))).toEqual([]);
});

test("routes to a PHP service reach the nginx service that answers for it", async () => {
  const { outputs, diagnostics } = await convert({
    ".lando.yml":
      "name: app\nrecipe: lemp\nconfig: {via: apache}\nproxy: {appserver: [app.lndo.site, own.lndo.site]}\n",
  });
  const proxy = routesOf(mapping(mapping(outputs[0]?.fragment).services));
  expect(Object.keys(proxy)).toEqual(["web"]);
  expect(proxy.web).toMatchObject([
    { hostname: "{{ app.name }}.{{ router.defaultDomain }}" },
    { hostname: "app.lndo.site" },
    { hostname: "own.lndo.site" },
  ]);
  expect(diagnostics.filter(({ message }) => message.includes(moved))).toEqual([]);
});

test.each(["node:24", "python:3.12", "ruby:3.3", "go:1.26", "dotnet:8.0"])(
  "a list of commands on %s runs one after the other in a shell",
  async (type) => {
    const run = (command: string) =>
      service(`services: {web: {type: "${type}", command: ${command}}}`, "web");
    expect(await run("[npm install, node server.js]")).toMatchObject({
      command: "npm install && node server.js",
    });
    expect(await run("npm start | tee log")).toMatchObject({ command: "npm start | tee log" });
  },
);

test("a MEAN app's commands run one after the other", async () => {
  const { command } = await service("recipe: mean\nconfig: {command: [npm install, npm run dev]}", "api");
  expect(command).toBe("npm install && npm run dev");
});

test("Compose split every other command into a program and its arguments", async () => {
  const plain = await web(", overrides: {command: [node, server.js]}");
  expect(plain.command).toEqual(["node", "server.js"]);
  const cli = await php(", via: cli, command: php -S 0.0.0.0:80");
  expect(cli.command).toEqual(["php", "-S", "0.0.0.0:80"]);
  expect((await php(", via: cli, command: [php, worker.php]")).command).toEqual(["php", "worker.php"]);
});

test.each([
  ['type: "php:8.3", via: nginx', "php"],
  ['type: "redis:7"', "redis"],
  ['type: "tomcat:10"', "tomcat"],
])("a command Lando 3 ignored does not start to run: %s", async (settings, type) => {
  const { command, notes } = await service(`services: {web: {${settings}, command: sleep 1}}`, "web");
  expect(command).toBeUndefined();
  expect(notes).toContain(`dropped: Lando 3 ignored command on ${type}.`);
});

test("a webroot that starts with a slash is still a folder of the app", async () => {
  expect(await php(", webroot: /web")).toMatchObject({ webroot: "web" });
  expect(await php(", webroot: /web, app_mount: disabled")).toMatchObject({ webroot: "/app/web" });
  const recipe = await service("recipe: lamp\nconfig: {webroot: /web}", "appserver");
  expect(recipe).toMatchObject({ webroot: "web" });
});

test("a full webroot path in a Lando 4 file stays when a Lando 3 file turns the mount off", async () => {
  const below = established({
    name: "app",
    lando: "^4",
    services: { web: { type: "php:8.3", webroot: "/app/web" } },
  });
  const { services } = await convert(
    { ".lando.local.yml": "services: {web: {app_mount: disabled}}\n" },
    below,
  );
  expect(services.web).toMatchObject({ appMount: false, webroot: "/app/web" });
});

test("a node service that runs a command says where its node_modules went, unless it installs them", async () => {
  const about = async (settings: string) => {
    const { notes } = await convert({
      ".lando.yml": `name: app\nservices: {web: {type: "node:24"${settings}}}\n`,
    });
    return notes.filter((note) => note.includes("node_modules")).length;
  };
  expect(await about("")).toBe(0);
  expect(await about(", command: node server.js")).toBe(1);
  expect(await about(", command: node server.js, build: [npm install -g pm2]")).toBe(1);
  for (const install of ["npm ci", "yarn", "pnpm install", "cd app && yarn && yarn build"])
    expect(await about(`, command: node server.js, build: ["${install}"]`), install).toBe(0);
  expect(await about(", command: npm install && npm start")).toBe(0);
  expect((await convert({ ".lando.yml": "name: app\nrecipe: mean\n" })).notes.join()).not.toContain(
    "node_modules",
  );
});

test.each([
  ["node:26", "", 1],
  ["node:24", "", 0],
  ["node:26", ", globals: {yarn: 1.22.22}", 0],
])("a %s service%s that runs yarn gets %d notes about it", async (type, globals, count) => {
  const { notes } = await convert({
    ".lando.yml": `name: app\nservices: {web: {type: "${type}", build: [yarn]${globals}}}\n`,
  });
  expect(notes.filter((note) => note.includes("runs yarn"))).toHaveLength(count);
});

test("a node service that uses /var/www gets a note, because Lando 4 does not keep it", async () => {
  const { notes } = await convert({
    ".lando.yml": 'name: app\nservices: {web: {type: "node:24", build: [cp a /var/www/b]}}\n',
  });
  expect(notes).toContainEqual(expect.stringMatching(/files in \/var\/www/u));
});

test("recipes whose own files depend on Lando say so once, and only for a new app", async () => {
  for (const [recipe, text] of [
    ["drupal11", "settings.php"],
    ["drupal10", "settings.php"],
    ["backdrop", "settings.php"],
    ["wordpress", "wp-config.php"],
    ["laravel", ".env file"],
  ] as const) {
    const main = `name: app\nrecipe: ${recipe}\n`;
    const first = await convert({ ".lando.yml": main });
    expect(
      first.notes.filter((note) => note.includes(text)),
      recipe,
    ).toHaveLength(1);
    const local = await convert(
      { ".lando.local.yml": `recipe: ${recipe}\nconfig: {php: "8.3"}\n` },
      first.outputs,
    );
    expect(
      local.notes.filter((note) => note.includes(text)),
      recipe,
    ).toEqual([]);
  }
});

test("steps around db-import have no place in Lando 4, and the note says what to do", async () => {
  const { diagnostics } = await convert({
    ".lando.yml": "name: app\nrecipe: lamp\nevents: {pre-db-import: [echo a], post-db-export: [echo b]}\n",
  });
  expect(
    diagnostics
      .filter(({ keyPath }) => keyPath[0] === "events")
      .map(({ kind, remediation }) => [kind, remediation]),
  ).toEqual([
    ["dropped", expect.stringContaining("before lando db:import")],
    ["dropped", expect.stringContaining("after lando db:export")],
  ]);
});

test("routes of a via: cli service go to what its own command serves, or away", async () => {
  const app = (settings: string) =>
    `name: app\nproxy: {web: ["x.lndo.site:8000"]}\nservices: {web: {type: "php:8.3", via: cli${settings}}}\n`;
  const own = await convert({ ".lando.yml": app(', command: "php -S 0.0.0.0:8000 -t /app"') });
  expect(own.services.web).toMatchObject({
    via: "apache",
    port: 8000,
    routes: [{ hostname: "x.lndo.site", endpoint: 8000 }],
  });
  expect(own.notes).toContainEqual(expect.stringContaining("so web has via: apache"));
  const idle = await convert({ ".lando.yml": app("") });
  expect(idle.services.web).toMatchObject({ via: "cli" });
  expect(idle.services.web).not.toHaveProperty("routes");
  expect(idle.notes).toContainEqual(
    expect.stringContaining("from the routes of web. With via: cli it runs no web server"),
  );
  // The same when a later file is the one with via: cli.
  const base = await convert({ ".lando.yml": app("").replace(", via: cli", "") });
  const later = await convert({ ".lando.local.yml": "services: {web: {via: cli}}\n" }, base.outputs);
  expect(mapping(later.services.web).routes ?? []).toEqual([]);
});

test("a later file's route to the app's address replaces the one a recipe option adds", async () => {
  const base = await convert({ ".lando.yml": "name: app\nrecipe: drupal11\n" });
  const later = await convert(
    { ".lando.local.yml": 'proxy: {appserver: ["app.lndo.site:3000"]}\n' },
    base.outputs,
  );
  // Lando 4 refuses one address with two ports, so the list has to be the whole one.
  expect(mapping(later.services.appserver).routes).toEqual([
    { hostname: "app.lndo.site", endpoint: 3000, scheme: "both" },
  ]);
});

test("a service with a route of its own can become PHP behind nginx", async () => {
  const base = await convert({
    ".lando.yml": "name: app\nservices: {web: {type: mailpit}}\nproxy: {web: ['web.lndo.site:3000']}\n",
  });
  const later = await convert(
    { ".lando.local.yml": "services: {web: {type: 'php:8.4', via: nginx}}\n" },
    base.outputs,
  );
  expect(later.services).toMatchObject({
    web: { via: "fpm", routes: [{ hostname: "web.lndo.site", endpoint: 3000 }] },
    "web-nginx": { type: "nginx", backend: "web" },
  });
});

test("a later file that has no routes keeps the ones a Compose service got from its proxy", async () => {
  const web = "appserver: {type: compose, services: {image: traefik/whoami, command: /whoami}}";
  const base = await convert({
    ".lando.yml": `name: app\nrecipe: lamp\nservices: {${web}}\nproxy: {appserver: [own.lndo.site]}\n`,
  });
  const later = await convert(
    { ".lando.local.yml": "services: {appserver: {healthcheck: false}}\n" },
    base.outputs,
  );
  expect(mapping(later.services.appserver).routes).toMatchObject([
    { hostname: "{{ app.name }}.{{ router.defaultDomain }}" },
    { hostname: "own.lndo.site" },
  ]);
});

test.each([
  ["image", "overrides: {image: acme/php:1}"],
  ["Dockerfile", "overrides: {build: ./docker}"],
])("PHP from an %s of the app's own gets no extensions, whichever file has it", async (_name, own) => {
  const cache = "config: {cache: redis}\n";
  const image = `services: {appserver: {${own}}}\n`;
  for (const { services } of [
    await convert({ [ONE]: `name: app\nrecipe: laravel\n${cache}${image}` }),
    ...(await bothWays(`name: app\nrecipe: laravel\n${cache}`, image)),
    ...(await bothWays(`name: app\nrecipe: laravel\n${image}`, cache)),
  ]) {
    expect(services.cache).toMatchObject({ type: "redis:7" });
    expect(services.appserver).not.toHaveProperty("extensions");
  }
});

test("PHP that only runs commands keeps no web server settings, and its command can serve port 80", async () => {
  const harness = await makeCorpusHarness();
  const stage = async (files: Files) =>
    (
      await harness.runFiles(
        Object.entries(files).map(([name, text]) => ({
          sourceId: name,
          name,
          bytes: new TextEncoder().encode(text),
        })),
      )
    ).stage;
  try {
    const cli = "services: {appserver: {via: cli}}\n";
    expect(await stage({ ".lando.yml": `name: app\n${LAMP}${cli}` })).toBe("valid");
    expect(await stage({ ".lando.yml": `name: app\n${LAMP}`, ".lando.local.yml": cli })).toBe("valid");
    for (const [route, port] of [
      ["", 80],
      [":8000", 8000],
    ] as const)
      expect(
        await stage({
          ".lando.yml": `name: app\nproxy: {web: ["x.lndo.site${route}"]}\nservices: {web: {type: "php:8.3", via: cli, command: "php -S 0.0.0.0:${port} -t /app"}}\n`,
        }),
      ).toBe("valid");
  } finally {
    await harness.dispose();
  }
  const { outputs } = await convert({ ".lando.yml": `name: app\n${LAMP}` });
  const { services } = await convert({ ".lando.local.yml": "services: {appserver: {via: cli}}\n" }, outputs);
  expect(services.appserver).not.toHaveProperty("allowOverride");
  expect(services.appserver).not.toHaveProperty("routes");
});

test("Apache still reads .htaccess files, unless the app brings its own server", async () => {
  expect(await service('services: {db: {type: "php:8.3"}}')).toMatchObject({ allowOverride: true });
  expect(await service("services: {db: {type: apache}}")).toMatchObject({ allowOverride: true });
  for (const settings of ["via: nginx", "via: cli", "overrides: {image: a/b}"])
    expect(await service(`services: {db: {type: "php:8.3", ${settings}}}`), settings).not.toHaveProperty(
      "allowOverride",
    );
  const { services } = await convert({
    ".lando.yml": 'name: app\nservices: {web: {type: "php:8.3"}}\n',
    ".lando.local.yml": "services: {web: {via: nginx}}\n",
  });
  expect(mapping(services.web).allowOverride ?? false).toBe(false);
});

test.each(["tomcat:10", "mailpit", "mailhog"])(
  "a route to port 80 of %s follows its web port",
  async (type) => {
    const text = `name: app\nservices: {web: {type: "${type}"}}\nproxy: {web: ["a.lndo.site:80"]}\n`;
    const { document } = await convert({ ".lando.yml": text });
    expect(routesOf(mapping(document.services))).toEqual({
      web: [{ hostname: "a.lndo.site", scheme: "both" }],
    });
  },
);

test("services that send to Mailpit still find it by the variables Lando 3 set", async () => {
  const mail = { MAIL_HOST: "mail", MAIL_PORT: "1025" };
  const php = 'name: app\nservices: {appserver: {type: "php:8.3"}, worker: {type: "php:8.3"}';
  const inbox = "services: {mail: {type: mailpit}}\n";
  const { services } = await convert({ ".lando.yml": `${php}, mail: {type: mailpit}}\n` });
  expect(services.appserver).toMatchObject({ environment: mail });
  expect(mapping(mapping(services.worker).environment)).not.toHaveProperty("MAIL_HOST");
  const layered = await convert({ ".lando.yml": `${php}}\n`, ".lando.local.yml": inbox });
  expect(layered.services.appserver).toMatchObject({ environment: mail });
  const below = await convert({ ".lando.yml": "name: app\nrecipe: lamp\n", ".lando.local.yml": inbox });
  expect(below.services.appserver).toMatchObject({ environment: mail });

  const listed = await convert({ ".lando.yml": `${php}, mail: {type: mailpit, mailFrom: [worker]}}\n` });
  expect(listed.services.worker).toMatchObject({ environment: mail });
  expect(mapping(mapping(listed.services.appserver).environment)).not.toHaveProperty("MAIL_HOST");
  const own = await convert({
    ".lando.yml":
      'name: app\nservices: {appserver: {type: "php:8.3", overrides: {environment: {MAIL_HOST: smtp.test}}}, mail: {type: mailpit}}\n',
  });
  expect(mapping(mapping(own.services.appserver).environment).MAIL_HOST).toBe("smtp.test");
});

test.each(["php", "php:8.3"])("a site config for type: %s is about the recipe's nginx", async (type) => {
  const { services, diagnostics } = await convert({
    [ONE]: `name: app\nrecipe: lemp\nservices: {appserver: {type: '${type}', config: {vhosts: site.conf}}}\n`,
  });
  for (const name of ["web", "appserver"]) expect(services[name]).not.toHaveProperty("mounts");
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["services", "appserver", "config", "vhosts"],
      remediation: expect.stringContaining("on web at /etc/nginx/conf.d/default.conf"),
    }),
  );
});

test("a type without PHP takes the recipe's PHP extensions away, in the same file and in a later one", async () => {
  const main = "name: app\nrecipe: laravel\nconfig: {cache: redis}\n";
  const change = "services: {appserver: {type: node:22, command: npm start}}\n";
  const recipe = await convert({ [ONE]: main });
  expect(recipe.services.appserver).toHaveProperty("extensions");
  for (const { services } of [
    await convert({ [ONE]: `${main}${change}` }),
    await convert({ [ONE]: main, [LOCAL]: change }),
    await convert({ [LOCAL]: change }, recipe.outputs),
  ])
    expect(services.appserver).not.toHaveProperty("extensions");
});

test("a recipe option of a later file gives no PHP extensions to a type without PHP", async () => {
  const below = await convert({
    [ONE]: "name: app\nrecipe: symfony\nservices: {appserver: {type: node:22}}\n",
  });
  const { services } = await convert({ [LOCAL]: "config: {cache: redis}\n" }, below.outputs);
  expect(services.cache).toBeDefined();
  expect(services.appserver).not.toHaveProperty("extensions");
});

test("a dependency with a condition joins the ones of a recipe option", async () => {
  const main = "recipe: symfony\nconfig: {cache: redis}\nservices: {mail: {type: mailpit}}\n";
  const change =
    "name: app\nservices: {appserver: {overrides: {depends_on: {mail: {condition: service_healthy}}}}}\n";
  const recipe = await convert({ ".lando.base.yml": main });
  const { services } = await convert({ [ONE]: change }, recipe.outputs);
  expect(mapping(services.appserver).depends_on).toEqual([
    { service: "cache", condition: "service_started" },
    { service: "database", condition: "service_started" },
    { service: "mail", condition: "service_healthy" },
  ]);
});

test("a task in the nginx of a lemp app keeps it when a file asks for apache, which changes nothing", async () => {
  const { document } = await convert({
    [ONE]: "name: app\nrecipe: lemp\nservices: {appserver_nginx: {overrides: {environment: {A: b}}}}\n",
    [LOCAL]: "config: {via: apache}\n",
    ".lando.user.yml": "tooling: {reload: {service: appserver_nginx, cmd: nginx -s reload}}\n",
  });
  expect(document.tooling?.reload).toMatchObject({ service: "web" });
});

test("a task in an nginx that another file takes away goes, with a note where the app wrote it", async () => {
  const files = (task: string) => ({
    [ONE]:
      "name: app\nrecipe: lamp\nconfig: {via: nginx}\nservices: {appserver_nginx: {overrides: {environment: {A: b}}}}\n",
    [LOCAL]: "config: {via: apache}\n",
    ".lando.user.yml": `tooling: {reload: ${task}}\n`,
  });
  const dropped = ({ diagnostics }: Awaited<ReturnType<typeof convert>>) =>
    diagnostics.flatMap(({ kind, keyPath }) =>
      kind === "dropped" && keyPath[0] === "tooling" ? [keyPath.join(".")] : [],
    );
  const plain = await convert(files("{service: appserver_nginx, cmd: ls}"));
  expect(plain.document.tooling ?? {}).not.toHaveProperty("reload");
  expect(dropped(plain)).toEqual(["tooling.reload.service"]);
  const chosen = await convert(
    files('{service: ":at", cmd: ls, options: {at: {default: appserver_nginx, describe: Where}}}'),
  );
  expect(JSON.stringify(chosen.document.tooling?.reload)).not.toContain("appserver_nginx");
  expect(dropped(chosen)).toEqual(["tooling.reload.options.at.default"]);
});

test.each([
  ["lamp", "appserver-nginx", "cli"],
  ["drupal11", "edge", "apache"],
])(
  "clears a converted service flag default when a later %s file removes nginx",
  async (recipe, nginx, via) => {
    const main = `name: app
recipe: ${recipe}
config: {via: nginx}
tooling:
  reload:
    service: ":host"
    cmd: nginx -s reload
    options: {host: {default: appserver_nginx}}
`;
    const below = await convert({ [ONE]: main });
    expect(below.document.tooling?.reload).toHaveProperty("flags.host-service.default", nginx);

    const next = await convert({ [LOCAL]: `config: {via: ${via}}\n` }, below.outputs);
    expect(next.services).not.toHaveProperty(nginx);
    expect(next.document.tooling?.reload).not.toHaveProperty("flags.host-service.default");
    expect(next.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: "needs-review",
        message: expect.stringContaining("tooling.reload.flags.host-service"),
      }),
    );
  },
);

test("Composer packages stay out where a file turns Composer off, with a note", async () => {
  const main = 'name: app\nservices: {web: {type: "php:8.3", composer_version: false}}\n';
  const packages = 'services: {web: {composer: {phpunit/phpunit: "*"}}}\n';
  const below = await convert({ [ONE]: main });
  for (const result of [
    await convert({ [ONE]: main, [LOCAL]: packages }),
    await convert({ [LOCAL]: packages }, below.outputs),
  ]) {
    expect(result.services.web).toMatchObject({ composer: false });
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ kind: "dropped", keyPath: ["services", "web", "composer"] }),
    );
  }
});

test("keeps a previously converted app task when a later file introduces a recipe with the same task", async () => {
  const base = "tooling: {composer: {service: appserver, cmd: custom-composer}}\n";
  const app = "name: app\nrecipe: drupal11\n";
  const below = await convert({ ".lando.base.yml": base });
  const next = await convert({ [ONE]: app }, below.outputs);

  expect(next.document.tooling?.composer).toMatchObject({ service: "appserver", cmd: "custom-composer" });
  expect(next.document.tooling?.composer).not.toHaveProperty("cmds");
});

test.each([
  {
    name: "composer",
    earlier: { cmd: "old-composer" },
    current: "[prepare-composer, run-composer]",
    replaced: "cmd",
    expected: { cmds: ["prepare-composer", "run-composer"] },
  },
  {
    name: "drush",
    earlier: { cmds: ["old-drush"] },
    current: "new-drush",
    replaced: "cmds",
    expected: { cmd: "new-drush" },
  },
])(
  "keeps only the new command when a recipe layer redefines the established $name task",
  async ({ name, earlier, current, replaced, expected }) => {
    const below = established({
      name: "app",
      tooling: { [name]: { _tag: "LandofileOverride", value: { service: "appserver", ...earlier } } },
    });
    const next = await convert(
      { [LOCAL]: `recipe: drupal11\ntooling: {${name}: {cmd: ${current}}}\n` },
      below,
    );

    expect(next.document.tooling?.[name]).toMatchObject({ service: "appserver", ...expected });
    expect(next.document.tooling?.[name]).not.toHaveProperty(replaced);
  },
);

test("ignores top-level path and command over an established raw Compose service", async () => {
  const main = "name: app\nservices: {one: {type: compose, services: {image: traefik/whoami}}}\n";
  const local =
    "services: {one: {path: [/unused], command: ignored, services: {command: [actual-command]}}}\n";
  const below = await convert({ [ONE]: main });
  const next = await convert({ [LOCAL]: local }, below.outputs);
  const whole = await convert({ [ONE]: main, [LOCAL]: local });

  expect(next.services.one).not.toHaveProperty("environment.PATH");
  expect(next.services.one).toHaveProperty("command", ["actual-command"]);
  expect(next.services.one).toEqual(whole.services.one);
  for (const key of ["path", "command"])
    expect(next.diagnostics).toContainEqual(
      expect.objectContaining({ kind: "dropped", keyPath: ["services", "one", key] }),
    );
  expect(next.diagnostics.filter(({ keyPath }) => keyPath.join(".") === "services.one.services")).toEqual([]);
});

test("drops an unused webroot from a layer over a legacy Compose service", async () => {
  const main = "name: app\nservices: {one: {type: compose, services: {image: traefik/whoami}}}\n";
  const local = "# Keep this note.\nservices: {one: {webroot: web}}\n";
  const converted = await convert({ [ONE]: main, [LOCAL]: local });
  expect(converted.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "dropped",
      sourceId: LOCAL,
      keyPath: ["services", "one", "webroot"],
      remediation: expect.not.stringContaining("LANDO_WEBROOT"),
    }),
  );
  expect(converted.services.one).not.toHaveProperty("webroot");
});

test("a later command of a MEAN app without Node.js says that nothing installs its packages", async () => {
  const below = await convert({
    [ONE]: "name: app\nrecipe: mean\nservices: {appserver: {type: php:8.4}}\n",
  });
  const { diagnostics } = await convert(
    { [LOCAL]: "services: {appserver: {command: npm start}}\n" },
    below.outputs,
  );
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      keyPath: ["services", "appserver", "command"],
      message: expect.stringContaining("npm install"),
    }),
  );
});

test.each([
  ["proxy", "proxy: {appserver: [a.lndo.site, b.lndo.site]}", "proxy:"],
  ["proxy.appserver", "proxy: {appserver: [a.lndo.site, b.lndo.site]}", "proxy: {appserver: }"],
])("an empty %s says that converted files still set it", async (setting, main, local) => {
  const below = await convert({ [ONE]: `name: app\nrecipe: lamp\n${main}\n` });
  const { diagnostics } = await convert({ [LOCAL]: `${local}\n` }, below.outputs);
  expect(diagnostics.map(({ kind, keyPath }) => [kind, keyPath.join(".")])).toEqual([
    ["needs-review", setting],
  ]);
});

test("an empty proxy has nothing to drop when only the recipe gave the app an address", async () => {
  const below = await convert({ [ONE]: "name: app\nrecipe: lamp\n" });
  const { diagnostics } = await convert({ [LOCAL]: "proxy:\n" }, below.outputs);
  expect(diagnostics.map(({ kind, keyPath }) => [kind, keyPath.join(".")])).toEqual([["dropped", "proxy"]]);
});

test("a recipe option that replaces an earlier service setting says so, whatever else the file sets", async () => {
  const below = await convert({
    [ONE]: "name: app\nrecipe: lamp\nservices: {appserver: {config: {php: a.ini}}}\n",
  });
  const { diagnostics } = await convert(
    {
      [LOCAL]: "config: {config: {php: b.ini}}\nservices: {appserver: {environment: {A: b}}}\n",
    },
    below.outputs,
  );
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ kind: "needs-review", keyPath: ["config", "config", "php"] }),
  );
});

const CLI_SERVER = 'services: {appserver: {overrides: {command: "php -S 0.0.0.0:80 -t /app"}}}\n';

test.each([
  ["in one file", [`config: {via: cli}\nproxy: {appserver: [x.lndo.site]}\n${CLI_SERVER}`]],
  ["with the address later", [`config: {via: cli}\n${CLI_SERVER}`, "proxy: {appserver: [x.lndo.site]}\n"]],
  ["with via: cli later", ["proxy: {appserver: [x.lndo.site]}\n", `config: {via: cli}\n${CLI_SERVER}`]],
])(
  "a server of the app's own under via: cli keeps the recipe's address beside the app's, %s",
  async (_, files) => {
    const [main = "", local] = files;
    const first = { [ONE]: `name: app\nrecipe: lamp\n${main}` };
    const below = await convert(first);
    const results =
      local === undefined
        ? [below]
        : [await convert({ ...first, [LOCAL]: local }), await convert({ [LOCAL]: local }, below.outputs)];
    for (const { services } of results) {
      expect(services.appserver).toMatchObject({ via: "apache" });
      const { routes } = mapping(services.appserver);
      const hostnames = (Array.isArray(routes) ? routes : []).map((route) => mapping(route).hostname);
      expect([...new Set(hostnames)].toSorted()).toEqual([
        "x.lndo.site",
        "{{ app.name }}.{{ router.defaultDomain }}",
      ]);
    }
  },
);

test("the port that the app's own addresses name is the one its server under via: cli listens on", async () => {
  const { services } = await convert({
    [ONE]:
      'name: app\nrecipe: lamp\nconfig: {via: cli}\nproxy: {appserver: ["x.lndo.site:8080"]}\nservices: {appserver: {overrides: {command: "php -S 0.0.0.0:8080 -t /app"}}}\n',
  });
  expect(services.appserver).toMatchObject({ via: "apache", port: 8080 });
});

test("via: cli takes the nginx of a lemp app away, and says so once", async () => {
  const { services, diagnostics } = await convert({
    [ONE]:
      "name: app\nrecipe: lemp\nconfig: {via: cli}\nproxy: {appserver: [x.lndo.site]}\nservices: {appserver: {overrides: {command: php -S 0.0.0.0:80}}, appserver_nginx: {app_mount: false}}\n",
  });
  expect(services).not.toHaveProperty("web");
  expect(diagnostics.flatMap(({ message }) => (message.includes("services.web") ? [message] : []))).toEqual([
    expect.stringMatching(/services\.web was removed, with what this app sets in services\.appserver_nginx/u),
  ]);
  // Nothing else has the recipe's address then.
  expect(JSON.stringify(mapping(services.appserver).routes)).toContain("router.defaultDomain");
});

test("a later command says that the one below it won in Lando 3 when it was under overrides", async () => {
  const below = await convert({
    [ONE]: "name: app\nservices: {web: {type: node:22, overrides: {command: npm run a}}}\n",
  });
  const { diagnostics } = await convert(
    { [LOCAL]: "services: {web: {command: npm run b, build: [npm ci]}}\n" },
    below.outputs,
  );
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ kind: "needs-review", keyPath: ["services", "web", "command"] }),
  );
});

test("a note names an address that another port took, also when only a path of it stays", async () => {
  const { diagnostics } = await convert({
    [ONE]:
      "name: app\nservices: {web: {type: php:8.3}}\nproxy: {web: [shop.lndo.site, shop.lndo.site/path, shop.lndo.site:3000]}\n",
  });
  expect(diagnostics.map(({ message }) => message)).toContainEqual(
    expect.stringMatching(/Removed shop\.lndo\.site\b/u),
  );
});

test("a recipe above a converted database says that it publishes the database's port", async () => {
  const below = await convert({
    [ONE]: "name: app\nservices: {database: {type: mysql:8.0, portforward: false}}\n",
  });
  const notes = async (own: string) =>
    (await convert({ [LOCAL]: `recipe: lamp\n${own}` }, below.outputs)).diagnostics
      .map(({ message }) => message)
      .filter((message) => message.includes("published the port of services.database"));
  expect(await notes("")).toHaveLength(1);
  // This file's own setting wins over the recipe's in Lando 3 too, so nothing is unclear.
  for (const portforward of [false, true, 3307])
    expect(await notes(`services: {database: {portforward: ${portforward}}}\n`)).toEqual([]);
});

test.each([true, 443])("an Apache site file hears about its certificates with ssl: %p", async (ssl) => {
  const { diagnostics } = await convert({
    [ONE]: `name: app\nservices: {web: {type: apache, ssl: ${ssl}, config: {vhosts: site.conf}}}\n`,
  });
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["services", "web", "config", "vhosts"],
      message: expect.stringContaining("no certificate in /certs"),
    }),
  );
});

test("a recipe option still sets what a file turned off, because the recipe's service stays", async () => {
  const { services } = await convert({
    [ONE]: "name: app\nrecipe: lamp\nservices: {appserver: false}\n",
    [LOCAL]: "config: {xdebug: true}\n",
  });
  expect(services.appserver).toMatchObject({ xdebug: true });
});

test("Varnish waits for its new backend when the same file takes a service from its list", async () => {
  const below = await convert({
    [ONE]:
      "name: app\nservices:\n  api: {type: node:22}\n  api2: {type: node:22}\n  extra: {type: node:22}\n  cache: {type: varnish, backends: [api], overrides: {depends_on: [extra]}}\n",
  });
  const { services } = await convert(
    { [LOCAL]: "services: {extra: false, cache: {backends: [api2]}}\n" },
    below.outputs,
  );
  expect(services.cache).toMatchObject({
    backend: "api2",
    depends_on: [{ service: "api" }, { service: "api2" }],
  });
});

test.each([
  ["a recipe's PHP", "recipe: lamp\n", { appMount: false }],
  [
    "a Compose service with the app",
    "services: {appserver: {type: compose, services: {image: 'x:1'}}}\n",
    { appMount: false },
  ],
  [
    "another l337 service",
    "services: {appserver: {api: 4, type: l337, image: 'x:1', volumes: ['./:/site']}}\n",
    { appMount: { target: "/site" } },
  ],
])("an l337 service has no app mount of its own over %s", async (_, main, expected) => {
  const below = await convert({ [ONE]: `name: app\n${main}` });
  const { services } = await convert(
    { [LOCAL]: "services: {appserver: {api: 4, type: l337, image: 'nginx:1.27'}}\n" },
    below.outputs,
  );
  expect(services.appserver).toMatchObject(expected);
});

test("a recipe option that replaces an earlier PHP file says so beside an image of the app's own too", async () => {
  const below = await convert({
    [ONE]: "name: app\nrecipe: lamp\nservices: {appserver: {config: {php: a.ini}}}\n",
  });
  const { diagnostics } = await convert(
    {
      [LOCAL]: "config: {config: {php: b.ini}}\nservices: {appserver: {overrides: {image: 'my/php:1'}}}\n",
    },
    below.outputs,
  );
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ kind: "needs-review", keyPath: ["config", "config", "php"] }),
  );
});

test("the router serves HTTPS for an app's own Apache site, whichever file has it or ssl", async () => {
  const site = 'type: "php:8.3", config: {vhosts: site.conf}';
  for (const [main, local] of [
    [site, "ssl: true"],
    ['type: "php:8.3", ssl: true', "config: {vhosts: site.conf}"],
    [`${site}, ssl: true`, "webroot: web"],
  ]) {
    const files = {
      [ONE]: `name: app\nservices: {web: {${main}}}\n`,
      [LOCAL]: `services: {web: {${local}}}\n`,
    };
    const below = await convert({ [ONE]: files[ONE] ?? "" });
    const later = await convert({ [LOCAL]: files[LOCAL] ?? "" }, below.outputs);
    // Lando's own site for HTTPS would answer in place of the app's.
    for (const { services } of [await convert(files), later])
      expect(services.web).toMatchObject({ mounts: [{ source: "site.conf" }], tls: { cert: false } });
  }
});

const ONE = ".lando.yml";
const LOCAL = ".lando.local.yml";
/** The app after its files convert one at a time, with every note. */
const oneByOne = async (first: string, second: string) => {
  const below = await convert({ [ONE]: first });
  // Only this tells a converted file without a recipe from one Lando 3 could read.
  const converted = below.outputs.map((output) => ({
    ...output,
    fragment: { lando: "^4" as const, ...mapping(output.fragment) },
  }));
  const above = await convert({ [LOCAL]: second }, converted);
  return {
    ...above,
    notes: above.diagnostics.map(({ message, remediation }) => `${message} ${remediation}`),
  };
};
/** Where the routes of a service go, as `host:port`. */
const ports = (document: Mapping, name: string): readonly string[] => {
  const routes = routesOf(mapping(document.services))[name];
  return [
    ...new Set(
      (Array.isArray(routes) ? routes : []).map(
        (route) => `${mapping(route).hostname}:${mapping(route).endpoint}`,
      ),
    ),
  ];
};
/** The same app from both files at once, and one file at a time. */
const bothWays = async (first: string, second: string) => [
  await convert({ [ONE]: first, [LOCAL]: second }),
  await oneByOne(first, second),
];

test.each([
  // Lando 4 reads the release from an official tag, or from the type beside an image it doesn't know.
  ["services: {db: {type: 'mysql:8.0', overrides: {image: 'mysql:8.0.35'}}, web: {type: php}}", "mysql:8.0"],
  ["services: {db: {type: 'mysql:8.0', overrides: {image: 'acme/db:1'}}, web: {type: php}}", "mysql:8.0"],
  [
    "services: {db: {type: 'mysql:8.0', overrides: {image: 'mysql:lts'}}, web: {type: php}}",
    "mysql:8.0",
    "mysql:8.0",
  ],
  [
    "services: {db: {type: 'mysql:8.0', overrides: {build: ./docker}}, web: {type: php}}",
    "mysql:8.0",
    "mysql:8.0",
  ],
  ["services: {db: {type: mysql, overrides: {image: 'mysql:5.7'}}, web: {type: php}}", "mysql", "mysql:8.0"],
  ["recipe: lamp\nservices: {database: {overrides: {image: 'mysql:5.7'}}}", "mysql", "mysql:8.0"],
])(
  "PHP gets a client for a MySQL image of the app's own where Lando 4 can't pick one: %s",
  async (...row) => {
    const [text, type, client] = row;
    const { services } = await convert({ [ONE]: `name: app\n${text}\nexcludes: []\n` });
    expect(services.db ?? services.database).toMatchObject({ type });
    expect(mapping(services.web ?? services.appserver).dbClient).toBe(client);
  },
);

test("a node service keeps nothing of the PHP it was, and no web root of its own", async () => {
  for (const { services } of await bothWays(
    "name: app\nservices: {web: {type: 'php:8.3', webroot: web}}\n",
    "services: {web: {type: 'node:24'}}\n",
  )) {
    expect(services.web).toMatchObject({ type: "node:24" });
    expect(services.web).not.toHaveProperty("webroot");
    expect(services.web).not.toHaveProperty("allowOverride");
  }
  const own = await service("services: {db: {type: 'node:24', webroot: web}}");
  expect(own).not.toHaveProperty("webroot");
  expect(own.notes).toContainEqual(expect.stringContaining("LANDO_WEBROOT"));
});

test("via: cli in a recipe's config takes its web server, and the tasks that read its address", async () => {
  const lemp = await convert({ [ONE]: "name: app\nrecipe: lemp\nconfig: {via: cli}\n" });
  expect(Object.keys(lemp.services).sort()).toEqual(["appserver", "database"]);
  const wordpress = await convert({ [ONE]: "name: app\nrecipe: wordpress\nconfig: {via: cli}\n" });
  const tooling = mapping(wordpress.document.tooling);
  expect(tooling["wp-install"]).toEqual({ disabled: true });
  expect(tooling["wp-replace-url"]).toEqual({ disabled: true });
  expect(tooling.wp).not.toHaveProperty("disabled");
});

test.each(["proxy: {web: [web.lndo.site]}", "services: {web: {portforward: true}}"])(
  "a node service that a later file reaches listens on port 80: %s",
  async (text) => {
    const first = "name: app\nservices: {web: {type: 'node:24', command: npm start}}\n";
    for (const { services } of await bothWays(first, `${text}\n`))
      expect(services.web).toMatchObject({ port: 80 });
  },
);

test.each(["image: 'my/php:1'", "build: ./docker"])(
  "PHP with overrides: {%s} gets the mail server's address, and not Lando's mail setup",
  async (own) => {
    const { services } = await convert({
      [ONE]: `name: app\nservices: {appserver: {type: php, overrides: {${own}}}, mail: {type: mailpit}}\n`,
    });
    expect(services.appserver).toMatchObject({ environment: { MAIL_HOST: "mail", MAIL_PORT: "1025" } });
    expect(services.mail).toMatchObject({ mailFrom: false });
  },
);

test("a later mailFrom joins the earlier one, and a service has the last of two mail servers", async () => {
  const first =
    "name: app\nservices: {web: {type: php}, w3: {type: php}, mail: {type: mailpit, mailFrom: [web]}}\n";
  for (const { services } of await bothWays(first, "services: {mail: {mailFrom: [w3]}}\n"))
    expect([mapping(services.mail).mailFrom ?? ["w3", "web"]].flat().toSorted()).toEqual(["w3", "web"]);
  const two = await convert({
    [ONE]: "name: app\nservices: {appserver: {type: php}, old: {type: mailpit}, new: {type: mailpit}}\n",
  });
  expect(two.services.old).toMatchObject({ mailFrom: false });
  expect(two.services.appserver).toMatchObject({ environment: { MAIL_HOST: "new" } });
  expect(two.notes).toContainEqual(expect.stringContaining("Two mail servers catch the mail of appserver"));
});

test.each(["apache", "nginx"])(
  "via: %s over a converted via: cli says what the web server misses",
  async (via) => {
    const { notes } = await oneByOne(
      "name: app\nrecipe: lamp\nconfig: {via: cli}\n",
      `services: {appserver: {via: ${via}}}\n`,
    );
    expect(notes).toContainEqual(expect.stringContaining("with via: cli, so it has no address"));
  },
);

test("a route the app gave PHP still names port 80 once nothing serves it", async () => {
  for (const { document } of await bothWays(
    "name: app\nrecipe: lamp\nproxy: {appserver: [www.lndo.site]}\n",
    "services: {appserver: {via: cli, command: php -S 0.0.0.0:80}}\n",
  ))
    expect(ports(document, "appserver")).toEqual([
      "{{ app.name }}.{{ router.defaultDomain }}:undefined",
      "www.lndo.site:80",
    ]);
});

test("a database login in the image's own variables wins over creds, as in Lando 3", async () => {
  const { creds, environment, notes } = await service(
    "services: {db: {type: mysql, creds: {user: ann}, overrides: {environment: {MYSQL_USER: bob}}}}",
  );
  expect(environment).toMatchObject({ MYSQL_USER: "bob" });
  expect(creds).not.toHaveProperty("user");
  expect(notes).toContainEqual(expect.stringContaining("so creds.user went"));
});

test("phpMyAdmin still looks for the database that another file replaced", async () => {
  for (const { services } of await bothWays(
    "name: app\nservices: {database: {type: mysql}, pma: {type: phpmyadmin}}\n",
    "services: {database: {type: postgres}}\n",
  ))
    expect(services.pma).toMatchObject({ hosts: ["database"], creds: { user: "root" } });
});

test.each([
  ["drupal11", "drush"],
  ["drupal10", "drush"],
  ["laravel", "artisan"],
  ["symfony", "console"],
])("a %s app whose appserver becomes node loses what only PHP runs", async (recipe, task) => {
  for (const { document, services } of await bothWays(
    `name: app\nrecipe: ${recipe}\n`,
    "services: {appserver: {type: 'node:24'}}\n",
  )) {
    const tooling = mapping(document.tooling);
    expect(tooling[task]).toEqual({ disabled: true });
    expect(mapping(tooling.composer).disabled ?? true).toBe(true);
    for (const key of ["composer", "webroot", "allowOverride", "uploadDirs"])
      expect(services.appserver).not.toHaveProperty(key);
  }
});

test("a Redis command of the app's own replaces the one persist was part of", async () => {
  const { persist, command, notes } = await service(
    "services: {db: {type: redis, persist: true, overrides: {command: redis-server --port 6379}}}",
  );
  expect(persist).toBeUndefined();
  expect(command).toEqual(["redis-server", "--port", "6379"]);
  expect(notes).toContainEqual(expect.stringContaining("made persist part of the Redis command"));
});

test("an address that one service lists twice goes to the port listed last", async () => {
  for (const { document } of await bothWays(
    "name: app\nrecipe: lamp\nproxy: {appserver: [app.lndo.site]}\n",
    "proxy: {appserver: ['app.lndo.site:3000']}\n",
  )) {
    expect(ports(document, "appserver")).toEqual(["app.lndo.site:3000"]);
  }
});

test.each([
  ["mongodb:7", "Lando 4 always gives MongoDB one"],
  ["postgres:16", "Kept the login Lando 3 gave database"],
])(
  "%s over a converted recipe says how its login changes, and takes no converted value for the author's",
  async (type, login) => {
    const { notes } = await oneByOne("name: app\nrecipe: lamp\n", `config: {database: '${type}'}\n`);
    expect(notes).toContainEqual(expect.stringContaining(login));
    expect(notes.join("\n")).not.toContain("An earlier file already sets");
  },
);

test("a recipe above a converted file leaves the service that file set up as it is", async () => {
  const { services } = await oneByOne(
    "name: app\nservices: {appserver: {type: 'php:8.3', overrides: {command: serve}}}\n",
    "recipe: symfony\n",
  );
  expect(services.appserver).toMatchObject({ type: "php:8.3", command: ["serve"] });
  expect(services.appserver).not.toHaveProperty("allowOverride");
});

test("a recipe above a converted file keeps the Composer version that file set", async () => {
  const { services } = await oneByOne(
    "name: app\nservices: {appserver: {type: 'php:8.3', composer_version: 2.7.7}}\n",
    "recipe: laravel\n",
  );
  expect(services.appserver).toHaveProperty("composer", { version: "2.7.7" });
});

test("a route to another port gives the service's portless routes their own", async () => {
  for (const { document } of await bothWays(
    "name: app\nservices: {one: {type: mailpit}}\nproxy: {one: [one.lndo.site]}\n",
    "proxy: {one: ['app.lndo.site:3000', '*.one.lndo.site']}\n",
  ))
    expect([...ports(document, "one")].sort()).toEqual([
      "*.one.lndo.site:8025",
      "app.lndo.site:3000",
      "one.lndo.site:8025",
    ]);
});

test.each([
  [
    "recipe: lamp\nservices: {appserver: {composer_version: false}}\n",
    "services: {appserver: {composer: {drush/drush: '*'}}}\n",
    "An earlier file turns Composer off",
  ],
  [
    "services: {web: {type: node, app_mount: false, run: [make]}}\n",
    "services: {web: {build: [npm ci]}}\n",
    "Lando 3 ran build steps before run steps",
  ],
  [
    "services: {database: {overrides: {image: 'mysql:8.0.35'}}}\n",
    "recipe: lamp\n",
    "this recipe gave services.database its type",
  ],
])("a file above a converted one says what that file can't show: %s", async (below, above, note) => {
  const { notes } = await oneByOne(`name: app\n${below}`, above);
  expect(notes).toContainEqual(expect.stringContaining(note));
});

test("settings for the nginx of a recipe whose appserver is node are refused where they were written", async () => {
  const { diagnostics } = await convert({
    [ONE]:
      "name: app\nrecipe: lemp\nconfig: {via: nginx}\nservices: {appserver: {type: 'node:24'}, appserver_nginx: {app_mount: false}}\n",
  });
  expect(diagnostics.find(({ kind }) => kind === "unsupported")).toMatchObject({
    keyPath: ["services", "appserver_nginx"],
  });
});

test("an unmounted Tomcat image of the app's own gets no web root", async () => {
  const { services } = await convert({
    [ONE]: "name: app\nservices: {web: {type: 'tomcat:10', overrides: {build: ./docker}}}\n",
    [LOCAL]: "services: {web: {app_mount: false}}\n",
  });
  expect(services.web).toMatchObject({ appMount: false });
  expect(services.web).not.toHaveProperty("webroot");
});

test("a web root set over a converted recipe reaches nginx, also without the app mount", async () => {
  const { services } = await oneByOne(
    "name: app\nrecipe: lemp\nservices: {appserver: {app_mount: false}}\n",
    "services: {appserver: {webroot: web}}\n",
  );
  expect(services.web).toMatchObject({ webroot: "web" });
});

test("the nginx in front of a removed PHP service goes with it", async () => {
  for (const { services } of await bothWays(
    "name: app\nrecipe: lamp\nservices: {one: {type: 'php:8.3', via: nginx}}\n",
    "services: {one: false}\n",
  ))
    expect(Object.keys(services).sort()).toEqual(["appserver", "database"]);
});

test("tasks and event steps of a removed service go with it", async () => {
  for (const { document, notes } of await bothWays(
    "name: app\nrecipe: lamp\nservices: {one: {type: node}, two: {type: node}}\ntooling: {t: {service: one, cmd: ls}}\nevents: {post-start: [{one: ls}, {two: ls}]}\n",
    "services: {one: null}\n",
  )) {
    expect(mapping(mapping(document.tooling).t).disabled ?? true).toBe(true);
    expect(mapping(document.events)["post-start"]).toEqual([{ cmd: "ls", service: "two" }]);
    expect(notes).toContainEqual(
      expect.stringContaining("Removed the steps of events.post-start that ran in one"),
    );
  }
});

test("a converted Symfony app gets the routes and connection URLs of a new one", async () => {
  const { services } = await convert({ [ONE]: "name: app\nrecipe: symfony\nconfig: {cache: redis}\n" });
  expect(services.appserver).toMatchObject({
    framework: "symfony",
    extensions: ["redis"],
    environment: {
      DATABASE_URL: expect.stringContaining("services.database.connectionUrl"),
      REDIS_URL: "{{ services.cache.connectionUrl }}",
    },
  });
  const { services: replaced } = await convert({
    [ONE]:
      "name: app\nrecipe: symfony\nservices: {database: {type: compose, services: {image: traefik/whoami}}}\n",
  });
  expect(replaced.appserver).not.toHaveProperty("environment.DATABASE_URL");
});

test("conversion leaves lando composer to the PHP service, and keeps the app's own", async () => {
  const { document } = await convert({ [ONE]: "name: app\nrecipe: lamp\n" });
  expect(document.tooling).not.toHaveProperty("composer");
  const own = await convert({
    [ONE]: "name: app\nrecipe: lamp\ntooling: {composer: {service: appserver, cmd: composer --ansi}}\n",
  });
  expect(mapping(own.document.tooling).composer).toMatchObject({ cmd: "composer --ansi" });
});

test.each(["false", "null"])("a service set to %s goes from everything that names it", async (gone) => {
  const app = `name: app
services:
  cache: {type: "redis:7"}
  job: {type: "node:22", overrides: {depends_on: [cache]}}
  web: {type: "node:22", overrides: {depends_on: {cache: {condition: service_healthy}, job: {condition: service_started}}}}
tooling:
  c: {service: cache, cmd: redis-cli}
  any: {service: ":where", cmd: ls, options: {where: {default: cache}}}
events: {post-start: [{cache: redis-cli ping}]}
`;
  for (const { document, services, notes } of await bothWays(app, `services: {cache: ${gone}}\n`)) {
    expect(services).not.toHaveProperty("cache");
    expect(services.job).not.toHaveProperty("depends_on");
    expect(services.web).toHaveProperty("depends_on", [{ service: "job", condition: "service_started" }]);
    expect(mapping(mapping(document.tooling).c).disabled ?? true).toBe(true);
    expect(mapping(document.tooling).any).not.toHaveProperty("flags.where.default");
    expect(mapping(document.events)["post-start"] ?? []).toEqual([]);
    expect(notes).toContainEqual(expect.stringContaining("Removed cache from services.job.depends_on."));
  }
  const { document, services } = await convert({
    [ONE]: app.replace('cache: {type: "redis:7"}', `cache: ${gone}`),
  });
  expect(services.job).not.toHaveProperty("depends_on");
  expect(document.events).toBeUndefined();
});

test("a removed service stays gone where a later file repeats what names it", async () => {
  const app = `name: app
services:
  cache: {type: "redis:7"}
  db: {type: "mysql:8.0"}
  job: {type: "node:22", overrides: {depends_on: [cache]}}
  web: {type: "node:22", overrides: {depends_on: [cache, db]}}
`;
  for (const { services } of await bothWays(
    app,
    "services: {cache: false, job: {overrides: {depends_on: [cache]}}, web: {overrides: {depends_on: [cache, db]}}}\n",
  )) {
    expect(services.job).not.toHaveProperty("depends_on");
    expect(services.web).toHaveProperty("depends_on", [{ service: "db" }]);
  }
});

test("a removed database goes from phpMyAdmin's hosts, written as one name", async () => {
  const { outputs } = await convert({
    [ONE]:
      "name: app\nservices: {db: {type: 'mysql:8.0'}, other: {type: 'mysql:8.0'}, pma: {type: phpmyadmin:5}}\n",
  });
  const established = outputs.map((output) => {
    const fragment = mapping(output.fragment);
    const services = mapping(fragment.services);
    const pma = { ...mapping(services.pma), hosts: "db" };
    return { ...output, fragment: { lando: "^4" as const, ...fragment, services: { ...services, pma } } };
  });
  const { services, notes } = await convert({ [LOCAL]: "services: {db: false}\n" }, established);
  expect(services.pma).not.toHaveProperty("hosts");
  expect(notes).toContainEqual(expect.stringContaining("Removed db from services.pma.hosts."));
});

test("a file that lists the same phpMyAdmin host replaces nothing", async () => {
  for (const { notes } of await bothWays(
    "name: app\nservices: {pma: {type: phpmyadmin:5}}\n",
    "services: {pma: {hosts: [database], overrides: {environment: {A: b}}}}\n",
  ))
    expect(notes).not.toContainEqual(expect.stringContaining("This replaces it."));
});

test("an app's own service goes, whatever another recipe calls its services", async () => {
  for (const { services } of await bothWays(
    'name: app\nrecipe: lamp\nservices: {api: {type: "node:22"}}\n',
    "services: {api: false, database: false, appserver: false}\n",
  )) {
    expect(services).not.toHaveProperty("api");
    expect(Object.keys(services)).toEqual(expect.arrayContaining(["appserver", "database"]));
  }
});

test("a later file's command joins the steps an earlier one has under the recipe's old name", async () => {
  for (const { document } of await bothWays(
    'name: app\nservices: {two: {type: "node:22"}}\ntooling: {t: {cmd: [{appserver: a}, {appserver: b}]}}\n',
    "recipe: mean\ntooling: {t: {cmd: [{appserver: c}]}}\n",
  ))
    expect(mapping(mapping(document.tooling).t).cmds).toEqual(
      ["a", "b", "c"].map((cmd) => ({ cmd, service: "api" })),
    );
});

test("MailHog follows the rules of Mailpit", async () => {
  const { services, notes } = await convert({
    [ONE]:
      "name: app\nservices: {php: {type: 'php:8.3'}, n: {type: 'node:22'}, pit: {type: mailpit, mailFrom: [php]}, hog: {type: mailhog, hogfrom: [php, n]}}\n",
  }).then(({ diagnostics, ...all }) => ({ ...all, notes: diagnostics.map(({ message }) => message) }));
  for (const name of ["php", "n"])
    expect(services[name]).toHaveProperty("environment", expect.objectContaining({ MAIL_HOST: "hog" }));
  expect(services.hog).toMatchObject({ type: "mailpit", mailFrom: ["php"] });
  expect(services.pit).toMatchObject({ type: "mailpit", mailFrom: false });
  expect(notes).toContainEqual(expect.stringContaining("Two mail servers catch the mail of php."));
});

test("a removed mail server says whose mail nothing catches now", async () => {
  const { notes } = await oneByOne(
    "name: app\nrecipe: lamp\nservices: {pit: {type: mailpit}, hog: {type: mailhog, hogfrom: [appserver]}}\n",
    "services: {hog: false}\n",
  );
  expect(notes).toContainEqual(
    expect.stringMatching(
      /hog no longer catches the mail of services\.appserver.*add appserver to services\.pit\.mailFrom/u,
    ),
  );
});

test("PHP that becomes Node.js over a converted file gets one note for what went", async () => {
  const { document, notes } = await oneByOne(
    'name: app\nservices: {web: {type: "php:8.3", via: nginx, webroot: web, composer_version: "2"}}\nproxy: {web_nginx: [b.lndo.site]}\n',
    'services: {web: {type: "node:22", command: npm start, overrides: {environment: {A: b}}}}\n',
  );
  expect(ports(document, "web")).toEqual(["b.lndo.site:undefined"]);
  expect(
    notes.map((note) => note.split(". ")[0]).filter((note) => !note?.includes("home directory")),
  ).toEqual([
    "An earlier file ran web as php",
    "Set port 80 on web, which Lando 3 used when a file named none",
    "Lando 4 keeps web's node_modules in its own volume, which starts empty, not in the project folder",
  ]);
  expect(notes[0]).toMatch(
    /its webroot, via, and composer, .*services\.web-nginx, .* its addresses go to web\./u,
  );
});

test("a service a later file removes gets no note that it stays", async () => {
  const { notes } = await oneByOne(
    'name: app\nrecipe: lamp\nservices: {web: {type: php}, cache: {type: "redis:7"}}\n',
    "services: {cache: null}\n",
  );
  expect(notes.filter((note) => note.includes("cache"))).toEqual([]);
});

test("nginx takes the route listed last for an address, and the other is named", async () => {
  const { document, diagnostics } = await convert({
    [ONE]:
      'name: app\nservices: {web: {type: "php:8.3", via: nginx}}\nproxy: {web: [x.lndo.site, "x.lndo.site:3000", y.lndo.site]}\n',
  });
  expect(ports(document, "web")).toEqual(["x.lndo.site:3000"]);
  expect(ports(document, "web-nginx")).toEqual(["y.lndo.site:undefined"]);
  expect(diagnostics.map(({ message }) => message)).toContainEqual(
    expect.stringMatching(
      /^Two routes under services\.web\.routes share an address.* Removed x\.lndo\.site\.$/u,
    ),
  );
});

test("Elasticsearch on a port its own setting names keeps it without a note", async () => {
  const web = await service(
    'services: {web: {type: "elasticsearch:8", port: 9500, overrides: {environment: {http.port: "9500"}}}}',
    "web",
  );
  expect(web.port).toBe(9500);
  expect(web.notes.filter((note) => note.startsWith("dropped"))).toEqual([]);
});

test("via: cli that becomes nginx names the settings nginx doesn't have", async () => {
  const { notes } = await oneByOne(
    'name: app\nrecipe: lamp\nservices: {web: {type: "php:8.3", via: cli, command: serve, port: 8080}}\n',
    "services: {web: {via: nginx}}\n",
  );
  expect(notes).toContainEqual(
    expect.stringContaining(
      "An earlier file set services.web.command and services.web.port, and services.web-nginx doesn't have them.",
    ),
  );
});

test("phpMyAdmin's hosts from two files join, first one first", async () => {
  for (const { services } of await bothWays(
    "name: app\nservices: {database: {type: mysql}, pma: {type: phpmyadmin, hosts: [database]}}\n",
    "services: {pma: {hosts: [db.example.com, database]}}\n",
  ))
    expect(services.pma).toMatchObject({
      hosts: ["database", "db.example.com"],
      creds: { password: "lando" },
    });
});

test("a recipe brings no Composer task to an app that turned Composer off", async () => {
  for (const { document } of await bothWays(
    "name: app\nservices: {appserver: {type: 'php:8.4', composer_version: false}}\n",
    "recipe: lamp\n",
  ))
    expect(mapping(mapping(document.tooling)["create-project"]).disabled ?? true).toBe(true);
});

test.each([
  [
    "3307",
    [
      { target: 3306, protocol: "tcp" },
      { target: 3306, published: 3307, protocol: "tcp" },
    ],
  ],
  ["false", [{ target: 3306, protocol: "tcp" }]],
  ["true", [{ target: 3306, protocol: "tcp" }]],
] as const)("a recipe keeps its explicit Compose port under portforward: %s", async (value, ports) => {
  const main = 'name: app\nrecipe: lamp\nservices: {database: {overrides: {ports: ["3306"]}}}\n';
  const local = `services: {database: {portforward: ${value}}}\n`;
  const first = await convert({ [ONE]: main });
  for (const { services } of [
    await convert({ [LOCAL]: local }, first.outputs),
    await convert({ [ONE]: main, [LOCAL]: local }),
  ]) {
    expect(mapping(services.database).ports).toHaveLength(ports.length);
    expect(mapping(services.database).ports).toEqual(expect.arrayContaining([...ports]));
  }
});

test("removing a converted mail sender explains how to reconnect it in another layer", async () => {
  const first = await convert({
    [ONE]: "name: app\nservices: {worker: {type: node:22}, mail: {type: mailpit, mailFrom: [worker]}}\n",
  });
  const { diagnostics } = await convert({ [LOCAL]: "services: {worker: null}\n" }, first.outputs);
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["services", "worker"],
      remediation: expect.stringContaining("services.mail.mailFrom"),
    }),
  );
});

test("a recipe explains what an earlier Compose service leaves out", async () => {
  const image = await convert({
    ".lando.base.yml": "services: {appserver: {overrides: {image: 'php:8.3-apache'}}}\n",
  });
  const result = await convert({ [ONE]: "name: app\nrecipe: wordpress\n" }, image.outputs);
  expect(result.services.appserver).toMatchObject({ type: "compose", image: "php:8.3-apache" });
  expect(result.notes).toContainEqual(expect.stringContaining("services.appserver.framework"));
});

test("nginx leaves an earlier removal of upload folders in place and names the setting", async () => {
  const recipe = await convert({ [ONE]: "name: app\nrecipe: laravel\n" });
  const image = await convert(
    { [LOCAL]: "services: {appserver: {overrides: {image: 'my/php:1'}}}\n" },
    recipe.outputs,
  );
  const result = await convert({ ".lando.user.yml": "services: {appserver: {via: nginx}}\n" }, [
    ...recipe.outputs,
    ...image.outputs,
  ]);
  expect(result.services["appserver-nginx"]).not.toHaveProperty("uploadDirs");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["services", "appserver", "via"],
      remediation: expect.stringContaining("services.appserver-nginx.uploadDirs"),
    }),
  );
});

test("WordPress tasks still read the public address on a port that stays with the backend", async () => {
  const main = "name: app\nrecipe: wordpress\n";
  const local = "services: {appserver: {type: 'node:24'}}\nproxy: {appserver: ['app.lndo.site:3000']}\n";
  const user = "config: {via: nginx}\nservices: {appserver: {type: 'php:8.3'}}\n";
  const recipe = await convert({ [ONE]: main });
  const node = await convert({ [LOCAL]: local }, recipe.outputs);
  for (const { document, services } of [
    await convert({ [ONE]: main, [LOCAL]: local, ".lando.user.yml": user }),
    await convert({ ".lando.user.yml": user }, [...recipe.outputs, ...node.outputs]),
  ]) {
    expect(ports(document, "appserver")).toEqual(["app.lndo.site:3000"]);
    expect(ports(document, "appserver-nginx")).toEqual([]);
    for (const task of ["wp-install", "wp-replace-url"]) {
      expect(mapping(mapping(document.tooling)[task]).cmd).toContainEqual(
        expect.stringMatching(/services(?:\.appserver|\["appserver"\])\.url/u),
      );
    }
    expect(mapping(services.appserver).via).toBe("fpm");
  }
});

test("a timing overlay on an existing host readiness check adds no container user", async () => {
  const web = { type: "php:8.3", readiness: { target: "host", command: "echo ready" } };
  const { services } = await convert(
    { [LOCAL]: "services: {web: {healthcheck: {delay: 1000}}}\n" },
    established({ name: "app", lando: "^4", services: { web } }),
  );
  expect(mapping(services.web).readiness).toMatchObject({
    target: "host",
    command: "echo ready",
    intervalSeconds: 1,
  });
  expect(mapping(services.web).readiness).not.toHaveProperty("user");
  const replacement = await convert(
    { [LOCAL]: "services: {web: {healthcheck: {command: id}}}\n" },
    established({ name: "app", lando: "^4", services: { web } }),
  );
  expect(mapping(replacement.services.web).readiness).toMatchObject({ command: "id", user: "root" });
  expect(mapping(replacement.services.web).readiness).not.toHaveProperty("target", "host");
});
