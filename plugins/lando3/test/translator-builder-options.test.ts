import { describe, expect, test } from "bun:test";
import { decodeLandofileSourceValue, isPlainRecord } from "@lando/sdk/landofile";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect } from "effect";
import { document, documentSet, fakeDecomposers } from "./fixtures/fake-decomposers.ts";
import { makeTestTranslator } from "./fixtures/test-ports.ts";

const translate = async (text: string) => {
  const translator = makeTestTranslator({
    decomposers: fakeDecomposers().decomposers,
    redactor: createRedactor("secrets"),
  });
  // Some of these files are valid in Lando 4 too. The empty excludes makes every one a Lando 3 file.
  const files = documentSet([document(".lando.yml", `${text}\nexcludes: []\n`)]);
  const result = await Effect.runPromise(translator.translate(files));
  const fragment = decodeLandofileSourceValue(result.outputs[0]?.fragment);
  const services = isPlainRecord(fragment) && isPlainRecord(fragment.services) ? fragment.services : {};
  return {
    web: services.web,
    notes: result.diagnostics.map(({ kind, keyPath, message }) => ({
      kind,
      key: keyPath.join("."),
      message,
    })),
  };
};

const ignoredByLando3 = /ignored by Lando 3 as well|Lando 3 ignored/u;

describe("options the Lando 3 service builders read", () => {
  test.each(["php:8.3", "node:22", "python:3.12", "ruby:3.3", "dotnet:8.0"])(
    "keeps the mounts %s gave to Compose",
    async (type) => {
      const { web, notes } = await translate(`
services:
  web:
    type: ${type}
    volumes:
      - /srv/shared:/shared
      - /scratch
      - {type: bind, source: $PWD, target: /site}
      - "\${HOME}/keys:/keys:ro"
`);
      expect(web).toMatchObject({
        volumes: [
          "/srv/shared:/shared",
          "/scratch",
          { type: "bind", source: ".", target: "/site" },
          "~/keys:/keys:ro",
        ],
      });
      expect(notes.filter(({ message }) => ignoredByLando3.test(message))).toEqual([]);
    },
  );

  test("says where a relative source pointed instead of mounting the app there", async () => {
    const { web, notes } = await translate(`
services:
  web:
    type: node:22
    volumes:
      - ./conf:/conf
      - /srv/shared:/shared
      - {type: bind, source: assets, target: /assets}
`);
    expect(web).toMatchObject({ volumes: ["/srv/shared:/shared"] });
    expect(notes).toContainEqual({
      kind: "dropped",
      key: "services.web.volumes.0",
      message: expect.stringContaining("not from your app"),
    });
    expect(notes).toContainEqual(expect.objectContaining({ kind: "dropped", key: "services.web.volumes.2" }));
  });

  test("lets overrides win a mount target and adds its other mounts and ports", async () => {
    const { web } = await translate(`
services:
  web:
    type: node:22
    volumes: ["/a:/one", "/b:/two"]
    ports: ["8081"]
    overrides:
      volumes: ["/c:/two", "/d:/three"]
      ports: ["8082"]
`);
    expect(web).toMatchObject({
      volumes: ["/a:/one", "/c:/two", "/d:/three"],
      ports: ["8081", "8082"],
    });
  });

  test("reports volumes as ignored only on a type that never read them", async () => {
    const { web, notes } = await translate(`services: {web: {type: "go:1.26", volumes: ["/a:/a"]}}`);
    expect(web).not.toHaveProperty("volumes");
    expect(notes).toContainEqual({
      kind: "dropped",
      key: "services.web.volumes",
      message: expect.stringMatching(ignoredByLando3),
    });
  });

  test.each([
    ["healthcheck: curl localhost", "readiness", { command: "curl localhost", user: "root" }],
    ["healthcheck: false", "readiness", false],
    [
      "healthcheck: {cmd: ready, retry: 3, delay: 2000}",
      "readiness",
      { command: "ready", user: "root", retries: 3, intervalSeconds: 2 },
    ],
    ["entrypoint: [/start, now]", "entrypoint", ["/start", "now"]],
    ["ports: ['3000:3000']", "ports", ["3000:3000"]],
  ])("converts %s on a catalog service", async (option, key, value) => {
    for (const type of ["mysql:8.0", "node:22"]) {
      const { web, notes } = await translate(`services: {web: {type: "${type}", ${option}}}`);
      expect(web).toMatchObject({ [key]: value });
      expect(notes.filter(({ message }) => ignoredByLando3.test(message))).toEqual([]);
    }
  });

  test("keeps the image a PHP service picked, which other types ignored", async () => {
    const php = await translate(`services: {web: {type: "php:8.3", image: "acme/php:1"}}`);
    expect(php.web).toMatchObject({ image: "acme/php:1" });
    const node = await translate(`services: {web: {type: "node:22", image: "acme/node:1"}}`);
    expect(node.web).not.toHaveProperty("image");
    expect(node.notes).toContainEqual(
      expect.objectContaining({ key: "services.web.image", message: expect.stringMatching(ignoredByLando3) }),
    );
  });

  test("builds PATH the way Lando 3 did, replacing its entries by position", async () => {
    const { web } = await translate(`services: {web: {type: "python:3.12", path: [/app/tools, /app/bin]}}`);
    expect(web).toMatchObject({
      environment: { PATH: "/app/tools:/app/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" },
    });
  });

  test("replaces PHP PATH entries by position without adding the retired helpers directory", async () => {
    const { web } = await translate('services: {web: {type: "php:8.3", image: acme/php:1, path: [/my/bin]}}');
    expect(web).toMatchObject({
      environment: {
        PATH: "/my/bin:/app/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/var/www/.composer/vendor/bin",
      },
    });
  });

  const systemPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const phpPath = `/app/vendor/bin:/app/bin:${systemPath}:/var/www/.composer/vendor/bin`;
  const nodePath = `/app/node_modules/.bin:/var/www/.npm-global/bin:${systemPath}`;

  test.each([
    ['type: "php:8.3", image: acme/php:1', phpPath],
    ['type: "node:22", overrides: {image: acme/node:1}', nodePath],
    ['type: "php:8.3", overrides: {build: ./php}', phpPath],
    ['type: "node:22", overrides: {build: ./node}', nodePath],
  ])("preserves the legacy project PATH for %s without any tooling", async (config, path) => {
    const { web } = await translate(`services: {web: {${config}}}`);
    expect(web).toMatchObject({ environment: { PATH: path } });
  });

  test("preserves an authored PATH instead of setting the custom image default", async () => {
    const { web } = await translate(
      'services: {web: {type: "php:8.3", overrides: {image: acme/php:1, environment: {PATH: /my/bin}}}}',
    );
    expect(web).toMatchObject({ environment: { PATH: "/my/bin" } });
  });

  test.each([
    ["scripts: [boot.sh]", "scripts", "every time the container started"],
    ["dataHome: shared_home", "dataHome", "/var/www"],
    ["refreshCerts: true", "refreshCerts", "CA certificates"],
    ["supportedIgnore: true", "supportedIgnore", "version"],
    ["supported: ['99']", "supported", "version"],
    ["pinPairs: {'8.0': 'mysql:8.0.1'}", "pinPairs", "image"],
    ["info: {note: hi}", "info", "lando info"],
    ["working_dir: /app/web", "working_dir", "tooling"],
    ["scanner: {delay: 5000}", "scanner.delay", "waited"],
  ])("says what %s did when Lando 4 has no setting for it", async (option, key, what) => {
    for (const type of ["mysql:8.0", "lando"]) {
      const image = type === "lando" ? "services: {image: 'alpine:3.21'}, " : "";
      const { notes } = await translate(`services: {web: {type: "${type}", ${image}${option}}}`);
      const own = notes.filter((note) => note.key === `services.web.${key}`);
      expect(own).toEqual([
        { kind: "dropped", key: `services.web.${key}`, message: expect.stringContaining(what) },
      ]);
      expect(own[0]?.message).not.toMatch(ignoredByLando3);
    }
  });

  test("does not say Lando 3 ignored what its own builders or an unknown plugin read", async () => {
    const internal = await translate(`services: {web: {type: "php:8.3", remoteFiles: {php: /etc/x.ini}}}`);
    expect(internal.notes).toContainEqual(
      expect.objectContaining({ kind: "dropped", key: "services.web.remoteFiles" }),
    );
    expect(internal.notes.filter(({ message }) => ignoredByLando3.test(message))).toEqual([]);

    const plugin = await translate(
      `services: {web: {type: "acme:1", flavor: mint, overrides: {image: "acme/app:1"}}}`,
    );
    const flavor = plugin.notes.filter(({ key }) => key === "services.web.flavor");
    expect(flavor).toHaveLength(1);
    expect(flavor[0]?.message).not.toMatch(ignoredByLando3);

    const typo = await translate(`services: {web: {type: "php:8.3", web_root: docs}}`);
    expect(typo.notes).toContainEqual({
      kind: "dropped",
      key: "services.web.web_root",
      message: "services.web.web_root is not a Lando 3 key and was ignored by Lando 3 as well.",
    });
  });

  test("keeps the Compose settings of an l337 service, which Lando 3 passed through", async () => {
    const { web, notes } = await translate(
      `services: {web: {api: 4, type: l337, image: "alpine:3.21", cap_add: [NET_ADMIN]}}`,
    );
    expect(web).toMatchObject({ cap_add: ["NET_ADMIN"] });
    expect(notes.filter(({ message }) => ignoredByLando3.test(message))).toEqual([]);
  });

  test("does not say Lando 3 ignored a task's stdio", async () => {
    const { notes } = await translate(
      `services: {web: {type: "node:22"}}\ntooling: {go: {service: web, cmd: ls, stdio: pipe}}`,
    );
    const own = notes.filter(({ key }) => key === "tooling.go.stdio");
    expect(own).toHaveLength(1);
    expect(own[0]?.message).not.toMatch(ignoredByLando3);
  });
});

describe("a Compose field written without a value", () => {
  test.each([
    "type: compose, entrypoint: null, services: {image: 'nginx:1', command: nginx}",
    "type: compose, services: {image: 'nginx:1', command: nginx, entrypoint: null}",
    "type: 'php:8.3', overrides: {entrypoint: null}",
    "type: 'php:8.3', entrypoint: null",
  ])("leaves the image's own: %s", async (service) => {
    const { web } = await translate(`services: {web: {${service}}}`);
    expect(web).toBeDefined();
    expect(web).not.toHaveProperty("entrypoint");
  });
});
