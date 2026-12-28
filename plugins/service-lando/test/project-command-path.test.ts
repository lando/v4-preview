import { expect, test } from "bun:test";
import { LandofileShape, ServiceName } from "@lando/sdk/schema";
import { Schema } from "effect";
import { node24ServiceType } from "../src/services/node.ts";
import { php83ServiceType } from "../src/services/php.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const system = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const php = (mount: string) => `${system}:${mount}/vendor/bin:${mount}/bin`;
const node = (mount: string) => `${system}:${mount}/node_modules/.bin`;

test.each([
  ["PHP Apache", php83ServiceType, {}, php("/app")],
  ["PHP FPM", php83ServiceType, { via: "fpm" }, php("/app")],
  ["PHP CLI", php83ServiceType, { via: "cli" }, php("/app")],
  ["PHP FPM's own image", php83ServiceType, { via: "fpm", image: "php:8.3-fpm-bookworm" }, php("/app")],
  ["PHP CLI's own image", php83ServiceType, { via: "cli", image: "php:8.3-cli-bookworm" }, php("/app")],
  ["PHP CLI with the FPM image", php83ServiceType, { via: "cli", image: "php:8.3-fpm-bookworm" }, undefined],
  ["PHP custom mount", php83ServiceType, { appMount: "/site/" }, php("/site")],
  ["PHP no mount", php83ServiceType, { appMount: false, webroot: "/var/www/html" }, undefined],
  ["PHP colon in mount", php83ServiceType, { appMount: "/a:b" }, undefined],
  ["PHP custom image", php83ServiceType, { image: "custom/php:8.3" }, undefined],
  ["PHP replacement build", php83ServiceType, { build: { context: "." } }, undefined],
  ["PHP authored PATH", php83ServiceType, { environment: { PATH: "" } }, ""],
  ["Node", node24ServiceType, {}, node("/app")],
  ["Node custom mount", node24ServiceType, { appMount: { target: "/site" } }, node("/site")],
  ["Node no mount", node24ServiceType, { appMount: false }, undefined],
  ["Node colon in mount", node24ServiceType, { appMount: "/a:b" }, undefined],
  ["Node custom image", node24ServiceType, { image: "custom/node:24" }, undefined],
  ["Node replacement build", node24ServiceType, { build: { context: "." } }, undefined],
  ["Node authored PATH", node24ServiceType, { environment: { PATH: "/my/bin" } }, "/my/bin"],
] as const)("%s plans the project command lookup path", async (_name, serviceType, fields, path) => {
  const serviceName = ServiceName.make("web");
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { web: { type: serviceType.id, ...fields } },
  });
  const service = landofile.services?.[serviceName];
  if (service === undefined) throw new Error("web service missing");

  const plan = await composeServicePlan({
    serviceType,
    service,
    appRoot: "/srv/apps/myapp",
    serviceName,
    metadata: { resolvedAt: "2026-05-17T22:00:00Z", source: "/srv/apps/myapp/.lando.yml", runtime: 4 },
  });

  expect(plan.environment.PATH).toBe(path);
});
