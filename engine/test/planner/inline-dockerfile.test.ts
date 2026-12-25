import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as Registry from "../../src/plugins/registry.ts";

const path = ["services", "web", "build", "dockerfile_inline"];
const lint = async (inline: string, loadedText?: string) => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-inline-dockerfile-"));
  try {
    await writeFile(
      join(cwd, ".lando.yml"),
      `name: inline-dockerfile\nservices:\n  web:\n    type: compose\n    build:\n      dockerfile_inline: ${JSON.stringify(inline)}\n`,
    );
    if (loadedText !== undefined) await writeFile(join(cwd, "Dockerfile.txt"), loadedText);
    return await Effect.runPromise(appConfigLint({ cwd }).pipe(Effect.provide(Registry.layer)));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};

test("lint locates a loaded image reference supplied as an inline Dockerfile", async () => {
  const result = await lint("{{ load('./Dockerfile.txt') }}", "alpine:3.22\n");
  expect(result.valid).toBe(false);
  expect(result.violations).toEqual([
    expect.objectContaining({
      rule: "landofile.validation",
      reason: "build.dockerfile-missing-from",
      severity: "error",
      path,
      line: 6,
      source: expect.objectContaining({ file: result.landofile, path }),
      suggestion: expect.stringContaining("image: alpine:3.22"),
    }),
  ]);
});

test.each([
  "# FROM alpine:3.22\n\nARG VERSION=3.22",
  "ARG NOTE=\\\nFROM alpine:3.22",
  "# escape=`\nARG NOTE=`\nFROM alpine:3.22",
  "FROMAGE alpine:3.22",
])("lint rejects an inline Dockerfile with no FROM instruction: %j", async (inline) => {
  const result = await lint(inline);
  expect(result.valid).toBe(false);
  expect(result.violations).toEqual([
    expect.objectContaining({ path, reason: "build.dockerfile-missing-from" }),
  ]);
});

test.each([
  "# syntax=docker/dockerfile:1\n# escape=`\n\n# Base version\nARG VERSION=3.22\nfrOm alpine:$VERSION",
  "FR\\\nOM alpine:3.22",
  "# escape=`\nFROM `\n  alpine:3.22",
])("lint accepts a FROM instruction with Dockerfile preamble or continuations: %j", async (inline) => {
  expect((await lint(inline)).violations).toEqual([]);
});

test("lint leaves an ambiguous heredoc FROM to the Dockerfile builder", async () => {
  expect((await lint("RUN <<EOF\nFROM alpine:3.22\nEOF")).violations).toEqual([]);
});

test.each([
  "# syntax=ghcr.io/acme/buildpack:1\nbuild: app",
  "# check=skip=all\n# syntax = acme/docker-dockerfile\nbuild: app",
  "#!/usr/bin/env lando\n# syntax=ghcr.io/acme/buildpack:1\nbuild: app",
  "// syntax=ghcr.io/acme/buildpack:1\nbuild({ app: true })",
  '{ "syntax": "ghcr.io/acme/buildpack:1", "build": "app" }',
])("lint leaves another syntax frontend's grammar to that frontend: %j", async (inline) => {
  expect((await lint(inline)).violations).toEqual([]);
});

test.each([
  "docker/dockerfile:1",
  "docker/dockerfile",
  "docker.io/docker/dockerfile:1.7-labs",
  "mirror.example:5000/hub/docker/dockerfile@sha256:abc",
])("lint still requires FROM for the %s frontend", async (frontend) => {
  expect((await lint(`# syntax=${frontend}\nRUN true`)).violations).toEqual([
    expect.objectContaining({ path, reason: "build.dockerfile-missing-from" }),
  ]);
});

test.each([
  "#!/bin/sh\nRUN true",
  " # syntax=ghcr.io/acme/buildpack:1\nRUN true",
  "// syntax=docker/dockerfile:1\nRUN true",
  '{ "build": "app" }',
])("lint requires FROM when no other frontend is named: %j", async (inline) => {
  expect((await lint(inline)).violations).toEqual([
    expect.objectContaining({ path, reason: "build.dockerfile-missing-from" }),
  ]);
});

test("lint lists every inline Dockerfile without FROM", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-inline-dockerfile-"));
  try {
    const service = (name: string, text: string) =>
      `  ${name}:\n    type: compose\n    build:\n      dockerfile_inline: "${text}"\n`;
    await writeFile(
      join(cwd, ".lando.yml"),
      `name: inline-dockerfile\nservices:\n${service("web", "RUN true")}${service("ok", "FROM alpine:3.22")}${service("worker", "alpine:3.22")}`,
    );
    const result = await Effect.runPromise(appConfigLint({ cwd }).pipe(Effect.provide(Registry.layer)));
    expect(result.violations.map(({ path, suggestion }) => [path, suggestion])).toEqual([
      [["services", "web", "build", "dockerfile_inline"], expect.stringContaining("FROM alpine:3.22")],
      [["services", "worker", "build", "dockerfile_inline"], expect.stringContaining("image: alpine:3.22")],
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
