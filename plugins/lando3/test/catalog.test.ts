import { describe, expect, test } from "bun:test";
import { CATALOG, LEGACY_TYPE_ALIASES, resolveCatalogType } from "../src/catalog.ts";
import { CAPABILITY_FRAGILE_KEYS, dispositionOf } from "../src/compose-disposition-of.ts";
import { testPorts } from "./fixtures/test-ports.ts";

describe("local service catalog", () => {
  test.each([
    ["php:8.3", "php:8.3"],
    ["mysql", "mysql:8.0"],
    ["mysql:8", "mysql:8.4"],
    ["mysql:8.0", "mysql:8.0"],
    ["mongo:7", "mongodb:7"],
    ["mongo", "mongodb:7"],
    ["apache:2.4", "apache"],
    ["php:8.3:extra", "php:8.3"],
    ["mysql:", "mysql:8.0"],
    ["go", "go:1.26"],
    ["python", "python:3.11"],
    ["ruby", "ruby:3.3"],
    ["mysql:8.0.36", "mysql:8.0"],
    ["lamp-php:8.3", "php:8.3"],
    ["drupal-mongo:7", "mongodb:7"],
    ["mysql:5.7.44", "mysql:8.0"],
  ] as const)("resolves %s to %s against published types", (input, v4Type) => {
    expect(resolveCatalogType(input, testPorts().serviceFacts)).toMatchObject({ _tag: "resolved", v4Type });
  });

  test.each([
    ["frobnicator", "frobnicator"],
    ["constructor", "constructor"],
    ["pantheon-php:8.3", "pantheon-php"],
  ] as const)("does not resolve unknown catalog type %s", (input, id) => {
    expect(resolveCatalogType(input, testPorts().serviceFacts)).toEqual({ _tag: "unknown-type", id });
  });

  test("exposes local lowering metadata when a service needs a port or config destination", () => {
    // Given / When
    const entry = CATALOG.mysql;
    // Then
    expect(entry).toEqual({
      configKeys: { database: "server" },
      lando3Default: "5.7",
    });
    expect(LEGACY_TYPE_ALIASES).toEqual({ mongo: "mongodb", mailhog: "mailpit" });
    expect(Object.keys(CATALOG)).toHaveLength(30);
  });
});

describe("local Compose dispositions", () => {
  test.each([
    ["tty", "rejected"],
    ["privileged", "preserved"],
    ["volumes.consistency", "rejected"],
    ["working_dir", "normalized"],
    ["build.ssh", "rejected"],
    ["unknownkey", "unknown"],
    ["build.context", "normalized"],
    ["deploy.replicas", "rejected"],
    ["deploy.resources.limits.memory", "preserved"],
    ["build.cache_to", "rejected"],
    ["constructor", "unknown"],
    ["build.future", "unknown"],
  ] as const)("classifies %s", (path, expected) => {
    // Given / When
    const result = dispositionOf(path);
    // Then
    expect(result).toBe(expected);
  });

  test("exposes provider-fragile fields for override lowering", () => {
    // Given / When / Then — Compose keys that match ServiceConfig stay unrenamed.
    expect([...CAPABILITY_FRAGILE_KEYS]).toEqual(["gpus", "deploy"]);
  });
});
