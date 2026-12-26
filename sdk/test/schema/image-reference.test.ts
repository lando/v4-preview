import { describe, expect, test } from "bun:test";
import {
  ServiceConfig,
  canonicalImageRepository,
  imageReferenceWithVersion,
  isValidImageReference,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import {
  authoringVerdicts,
  parseOptions,
  runtimeVerdicts,
  serviceWith,
  uniformAuthoring,
} from "./landofile-parity-harness.ts";

const decodeService = Schema.decodeUnknownResult(ServiceConfig);

describe("canonicalImageRepository", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  test.each([
    ["mariadb", "docker.io/library/mariadb"],
    [`index.docker.io/library/mariadb:11.4@${digest}`, "docker.io/library/mariadb"],
    [`mariadb@${digest}`, "docker.io/library/mariadb"],
    ["valkey/valkey:8", "docker.io/valkey/valkey"],
    ["ghcr.io/library/mariadb:11.4", "ghcr.io/library/mariadb"],
    ["localhost:5000/mariadb:11.4", "localhost:5000/mariadb"],
  ])("names the repository of %s", (image, repository) => {
    expect(canonicalImageRepository(image)).toBe(repository);
  });
});

describe("OCI container image reference validation (#3665)", () => {
  test.each([
    "nginx",
    "nginx:1.27",
    "nginx:1.27-alpine",
    "scratch",
    "docker.io/library/busybox:1.37",
    "ghcr.io/lando/php:8.3-fpm-bookworm",
    "localhost:5000/my-org/my_app.v1:latest",
    "localhost/my-app",
    "127.0.0.1:5000/team/api:v1.2.3",
    "[::1]:5000/team/api:1",
    "Registry.Example.com/team/my--app:RELEASE.2024-01-01T00-00-00Z",
    `ghcr.io/lando/php:8.3@sha256:${"a".repeat(64)}`,
    `busybox@sha256:${"0123456789abcdef".repeat(4)}`,
    `busybox@sha512:${"0123456789abcdef".repeat(8)}`,
    `busybox@blake3:${"a".repeat(32)}`,
    `${"a".repeat(255)}:1`,
    `localhost:5000/${"a".repeat(240)}:1`,
  ])("accepts valid image reference %j across authoring and runtime stages", async (image) => {
    const input = serviceWith({ image });
    expect(isValidImageReference(image)).toBe(true);
    expect(await authoringVerdicts(input), image).toEqual(uniformAuthoring(true));
    expect(runtimeVerdicts(input), image).toEqual({ decode: true, runtime: true });
    expect(Result.isSuccess(decodeService({ image }, parseOptions)), image).toBe(true);
  });

  test.each([
    "busybox:$BB_TAG",
    "Node:22",
    "node:latest:x",
    "MyOrg/app:1",
    "registry.example.com/MyApp:1",
    "",
    "nginx alpine",
    "node:",
    ":latest",
    "foo//bar",
    "foo/.bar",
    "foo..bar:1",
    "foo___bar:1",
    "node:.bad",
    "node:-bad",
    `node:${"a".repeat(129)}`,
    "busybox@sha256:short",
    `busybox@sha256:${"a".repeat(63)}`,
    `busybox@sha256:${"a".repeat(65)}`,
    `busybox@sha512:${"a".repeat(64)}`,
    `busybox@blake3:${"a".repeat(31)}`,
    "busybox@notadigest",
    "nginx:1.27\n",
    `${"a".repeat(60)}/${"b".repeat(60)}/${"c".repeat(60)}/${"d".repeat(60)}/${"e".repeat(20)}:1`,
    `localhost:5000/${"a".repeat(241)}:1`,
  ])(
    "rejects malformed image reference %j across editor, standard, authoring, and runtime stages",
    async (image) => {
      const input = serviceWith({ image });
      expect(isValidImageReference(image)).toBe(false);
      expect(await authoringVerdicts(input), image).toEqual(uniformAuthoring(false));
      expect(runtimeVerdicts(input), image).toEqual({ decode: false, runtime: false });
    },
  );

  test("rejects adversarial long inputs in linear time", () => {
    const start = performance.now();
    for (const candidate of [
      `${"a".repeat(50_000)}!`,
      ":".repeat(50_000),
      `${"a:".repeat(127)}${"x".repeat(50_000)}`,
      `${"a/".repeat(25_000)}:1`,
    ]) {
      expect(isValidImageReference(candidate)).toBe(false);
    }
    expect(performance.now() - start).toBeLessThan(100);
  });

  test("still admits expressions in image at authoring time for resolution before runtime decode", async () => {
    const input = serviceWith({ image: "busybox:{{ env.BB_TAG }}" });
    expect(await authoringVerdicts(input)).toEqual(uniformAuthoring(true));
    expect(runtimeVerdicts(input)).toEqual({ decode: false, runtime: false });
  });
});

describe("selecting another version of an image", () => {
  test.each([
    ["postgres:17", "16", "postgres:16"],
    ["postgres:17-alpine", "16", "postgres:16-alpine"],
    ["postgres:17.2-alpine3.20", "16", "postgres:16-alpine3.20"],
    ["docker.io/library/mysql:8.4.3-oraclelinux9", "8.0", "docker.io/library/mysql:8.0-oraclelinux9"],
    ["localhost:5000/team/mariadb:11.4-noble", "10.11.8", "localhost:5000/team/mariadb:10.11.8-noble"],
    ["postgres", "16", "postgres:16"],
    ["postgres:latest", "16", "postgres:16"],
    ["postgres:latest-alpine", "16", "postgres:16-alpine"],
    ["postgres:alpine", "16", "postgres:16-alpine"],
    ["postgres:bookworm", "16", "postgres:16-bookworm"],
    ["localhost:5000/team/postgres", "16", "localhost:5000/team/postgres:16"],
    ["pgvector/pgvector:pg18", "16", "pgvector/pgvector:pg16"],
    ["pgvector/pgvector:0.8.1-pg18-trixie", "16", "pgvector/pgvector:0.8.1-pg16-trixie"],
    ["postgis/postgis:17-3.5-alpine", "16", "postgis/postgis:16-3.5-alpine"],
    // The digest names the old version's bytes.
    [`postgres:17-alpine@sha256:${"a".repeat(64)}`, "16", "postgres:16-alpine"],
  ])("%s at %s is %s", (image, version, expected) => {
    expect(imageReferenceWithVersion(image, version)).toBe(expected);
  });

  test.each(["mysql:lts", `postgres@sha256:${"a".repeat(64)}`])(
    "%s does not say which variant it is",
    (image) => {
      expect(imageReferenceWithVersion(image, "16")).toBeUndefined();
    },
  );
});
