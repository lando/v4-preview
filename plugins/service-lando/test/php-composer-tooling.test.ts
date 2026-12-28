import { expect, test } from "bun:test";
import { ServiceConfig } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { php83ServiceType } from "../src/services/php.ts";

const tooling = async (input: Readonly<Record<string, unknown>> = {}) => {
  const resolution = await Effect.runPromise(
    php83ServiceType.resolve({
      appName: "myapp",
      name: "web",
      service: Schema.decodeUnknownSync(ServiceConfig)({ type: "php:8.3", ...input }),
      appRoot: "/srv/apps/php-composer",
      metadata: { resolvedAt: "2026-10-28T00:00:00Z", source: "php-composer", runtime: 4 },
    }),
  );
  return resolution.tooling ?? {};
};

const composer = {
  cmd: ["/usr/local/bin/composer"],
  description: "Run Composer inside the web service.",
  wrapper: true,
  whenStopped: "park" as const,
};

test.each([
  {},
  { via: "fpm" },
  { via: "cli" },
  { composer: "2.7.7" },
  { composer: { packages: { "drush/drush": "^13.0" } } },
  // The planner stamps the catalog tag, and additive scripts keep Lando's image.
  { image: "php:8.3-apache-bookworm" },
  { build: { app: ["composer install"] } },
])("contributes composer where Lando installs it: %j", async (config) => {
  expect(await tooling(config)).toEqual({ composer });
});

test.each([
  { composer: false },
  { image: "registry.example/php:custom" },
  { build: { context: "." } },
  { build: { context: "." }, image: "php:8.3-apache-bookworm" },
])("contributes no composer where Lando does not install it: %j", async (config) => {
  expect(await tooling(config)).toEqual({});
});

test("composer and the xdebug toggle are independent", async () => {
  expect(await tooling({ xdebug: true })).toMatchObject({ composer, xdebug: {} });
  const withoutComposer = await tooling({ xdebug: true, composer: false });
  expect(withoutComposer).toMatchObject({ xdebug: {} });
  expect(withoutComposer).not.toHaveProperty("composer");
});
