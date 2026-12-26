import { expect, test } from "bun:test";
import { ServiceName } from "@lando/sdk/schema";
import { DEFAULT_PHP_VERSION } from "../../src/recipes/builtin/source-php.ts";
import { loadBuiltinRecipe } from "../_support/recipe-output.ts";

const defaultPhp = `php:${DEFAULT_PHP_VERSION}`;

test.each(["drupal", "drupal-cms", "drupal-contrib"])(
  "%s preserves Apache/FPM variants through shared compilation",
  async (id) => {
    const apache = await loadBuiltinRecipe(id, { webserver: "apache" });
    const fpm = await loadBuiltinRecipe(id, { webserver: "nginx" });
    const first = apache.document.services?.[ServiceName.make("appserver")];
    const second = fpm.document.services?.[ServiceName.make("appserver")];
    expect(first).toMatchObject({
      type: defaultPhp,
      composer: "2",
      port: 80,
      allowOverride: true,
    });
    expect(first?.framework).toBeUndefined();
    expect(second).toMatchObject({ type: defaultPhp, composer: "2", via: "fpm" });
    expect(second?.framework).toBeUndefined();
    expect(second?.routes).toBeUndefined();
    expect(second?.port).toBeUndefined();
    expect(fpm.document.services?.[ServiceName.make("edge")]).toMatchObject({
      backend: "appserver",
      type: "nginx",
    });
    if (id === "drupal-cms") {
      expect(second?.build?.artifact).toEqual(first?.build?.artifact);
    }
  },
);

test("wordpress-plugin preserves Apache/FPM variants through shared compilation", async () => {
  const apache = await loadBuiltinRecipe("wordpress-plugin", { webserver: "apache", slug: "example" });
  const fpm = await loadBuiltinRecipe("wordpress-plugin", { webserver: "nginx", slug: "example" });
  const first = apache.document.services?.[ServiceName.make("appserver")];
  const second = fpm.document.services?.[ServiceName.make("appserver")];
  expect(first).toMatchObject({
    type: defaultPhp,
    framework: "wordpress",
    composer: "2",
    port: 80,
    allowOverride: true,
  });
  expect(second).toMatchObject({ type: defaultPhp, framework: "wordpress", composer: "2", via: "fpm" });
  expect(second?.routes).toBeUndefined();
  expect(second?.port).toBeUndefined();
  expect(fpm.document.services?.[ServiceName.make("edge")]).toMatchObject({
    backend: "appserver",
    type: "nginx",
    webroot: "/app",
  });
});
