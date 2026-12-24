import { describe, expect, test } from "bun:test";
import { decodeLandofileSourceValue, isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect } from "effect";
import { document, documentSet, fakeDecomposers } from "./fixtures/fake-decomposers.ts";
import { LANDO3_PHP, LANDO3_PHP_APACHE, LANDO3_PHP_PATH } from "./fixtures/lando3-defaults.ts";
import { makeTestTranslator } from "./fixtures/test-ports.ts";

const translate = async (files: Readonly<Record<string, string>>) => {
  const translator = makeTestTranslator({
    decomposers: fakeDecomposers().decomposers,
    redactor: createRedactor("secrets"),
  });
  const result = await Effect.runPromise(
    translator.translate(documentSet(Object.entries(files).map(([name, text]) => document(name, text)))),
  );
  return {
    services: mergeLandofiles(
      result.outputs.map(({ fragment }) => decodeLandofileSourceValue(fragment)).filter(isPlainRecord),
    ).services,
    notes: result.diagnostics.map(({ kind, keyPath, message }) => ({
      kind,
      key: keyPath.join("."),
      message,
    })),
  };
};

describe("a service without the app mounted", () => {
  test.each([
    ["php:8.3", "", "/app"],
    ["php:8.3", "webroot: web", "/app/web"],
    ["nginx", "webroot: ./web/", "/app/web"],
    ["apache", "webroot: /web", "/app/web"],
  ])("%s %s serves %s", async (type, webroot, expected) => {
    const { services } = await translate({
      ".lando.yml": `services: {web: {type: "${type}", app_mount: disabled, ${webroot}}}`,
    });
    expect(services).toMatchObject({ web: { appMount: false, webroot: expected } });
  });

  test.each([
    ["app_mount: disabled", "webroot: web"],
    ["webroot: web", "app_mount: disabled"],
  ])("finds the webroot when one file has %s and the next %s", async (first, second) => {
    const { services } = await translate({
      ".lando.yml": `services: {web: {type: "php:8.3", ${first}}}`,
      ".lando.local.yml": `services: {web: {${second}}}`,
    });
    expect(services).toMatchObject({ web: { appMount: false, webroot: "/app/web" } });
  });

  test("leaves the app mounted in the nginx in front of it, and says what nginx can't serve", async () => {
    const { services, notes } = await translate({
      ".lando.yml": 'services: {web: {type: "php:8.3", via: nginx, webroot: web, app_mount: disabled}}',
    });
    expect(services).toEqual({
      web: { type: "php:8.3", ...LANDO3_PHP, via: "fpm", appMount: false, webroot: "/app/web" },
      "web-nginx": { type: "nginx", backend: "web", webroot: "web" },
    });
    expect(notes).toContainEqual(
      expect.objectContaining({
        kind: "needs-review",
        key: "services.web.app_mount",
        message: expect.stringContaining("404"),
      }),
    );
  });

  test("an app_mount on the nginx entry applies to that nginx", async () => {
    const { services } = await translate({
      ".lando.yml": `services:
  web: {type: "php:8.3", via: nginx, app_mount: disabled}
  web_nginx: {app_mount: disabled}`,
    });
    expect(services).toMatchObject({ "web-nginx": { appMount: false, webroot: "/app" } });
  });

  test.each([
    ["nothing is mounted at /app", "", "app"],
    ["other paths are mounted", "overrides: {volumes: ['./src:/src']}", "app"],
    ["a mount could keep the files", "overrides: {volumes: ['./src:/app']}", "prepare"],
    ["a mount could keep some files", "volumes: ['/srv/vendor:/app/vendor']", "prepare"],
  ])("when %s, build hooks run in the right place", async (_name, volumes, phase) => {
    const { services } = await translate({
      ".lando.yml": `services: {web: {type: "php:8.3", app_mount: disabled, build: [make site], run: [warm], ${volumes}}}`,
    });
    const steps = [{ run: "make site" }];
    expect(services).toMatchObject({
      web: { build: phase === "app" ? { app: [...steps, { run: "warm" }] } : { prepare: steps } },
    });
  });

  test("moves hooks from the file below when a later file turns the mount off", async () => {
    const { services } = await translate({
      ".lando.yml": 'services: {web: {type: "php:8.3", build: [make site]}}',
      ".lando.local.yml": "services: {web: {app_mount: disabled}}",
    });
    expect(services).toEqual({
      web: {
        type: "php:8.3",
        ...LANDO3_PHP_APACHE,
        appMount: false,
        webroot: "/app",
        build: { app: [{ run: "make site" }] },
        environment: { PATH: LANDO3_PHP_PATH },
      },
    });
  });
});
