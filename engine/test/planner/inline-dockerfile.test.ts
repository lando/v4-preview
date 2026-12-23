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
