import { expect, test } from "bun:test";
import { withStartedBackend, withoutApacheSettings } from "../src/recipe-conflicts.ts";

const varnish = { type: "varnish:6", backend: "web" };

test.each([
  ["node:22", {}, ["web"]],
  ["node:22", { readiness: false }, ["web"]],
  ["node:22", { readiness: { command: "true" } }, undefined],
  ["nginx", {}, undefined],
  ["nginx", { readiness: false }, ["web"]],
])("Varnish in front of %s with %j", (type, check, waits) => {
  expect(withStartedBackend(varnish, {}, () => ({ type, ...check }))?.depends_on).toEqual(waits);
});

test("a wait the app wrote for the backend stays", () => {
  const own = { ...varnish, depends_on: { web: { condition: "service_healthy" } } };
  expect(withStartedBackend(own, {}, () => ({ type: "node:22" }))).toBeUndefined();
});

test("other waits stay beside the backend", () => {
  const own = { ...varnish, depends_on: { db: { condition: "service_healthy" } } };
  expect(withStartedBackend(own, {}, () => ({ type: "node:22" }))?.depends_on).toEqual({
    db: { condition: "service_healthy" },
    web: { condition: "service_started" },
  });
});

test("Apache settings the app wrote itself are left to lint", () => {
  expect(
    withoutApacheSettings(
      { image: "php:7.4-apache", allowOverride: true },
      { type: "php:8.3", allowOverride: true },
    ),
  ).toBeUndefined();
});
