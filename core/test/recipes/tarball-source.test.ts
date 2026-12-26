import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { layer as downloaderLayer } from "@lando/http-client/downloader";
import { layerWith } from "@lando/http-client/live";
import { RecipeSourceError } from "@lando/sdk/errors";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import { Downloader } from "@lando/sdk/services";
import { Effect, Layer } from "effect";

import { makeArchiveTransport } from "../../src/recipes/archive-transport.ts";
import { resolveTarballRecipeSource } from "../../src/recipes/tarball-source.ts";
import { makeArchiveTransportForBytes, withRecipeSources } from "../_support/recipe-source-session.ts";

const VALID_RECIPE = `id: remote-recipe
title: Remote Recipe
description: A tarball sourced recipe.
version: 0.1.0
config:
  lando: "^4"
`;

const withTempRoot = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-tarball-recipe-")));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const makeTarball = async (files: Readonly<Record<string, string>>): Promise<Uint8Array> => {
  const stage = await realpath(await mkdtemp(join(tmpdir(), "lando-tarball-build-")));
  const content = join(stage, "content");
  const out = join(stage, "archive.tar.gz");
  try {
    await mkdir(content, { recursive: true });
    for (const [rel, fileContent] of Object.entries(files)) {
      const target = join(content, rel);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, fileContent);
    }
    const proc = Bun.spawn({
      cmd: ["tar", "-czf", out, "-C", content, "."],
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(`tar failed: ${stderr}`);
    return new Uint8Array(await Bun.file(out).arrayBuffer());
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
};

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The real Downloader-backed archive transport over a fake fetch that answers each URL from `answer`. */
const downloaderArchiveTransport = async (answer: (url: string) => Response, hops: string[]) => {
  const fetchImpl: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      hops.push(String(input));
      return answer(String(input));
    },
    { preconnect: fetch.preconnect },
  );
  const downloader = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* Downloader;
      }),
    ).pipe(Effect.provide(downloaderLayer.pipe(Layer.provide(layerWith({ fetch: fetchImpl, env: {} }))))),
  );
  return makeArchiveTransport(downloader);
};

const expectKind = async (promise: Promise<unknown>, kind: RecipeSourceError["kind"]) => {
  try {
    await promise;
    throw new Error(`expected ${kind}`);
  } catch (cause) {
    expect(cause).toBeInstanceOf(RecipeSourceError);
    if (!(cause instanceof RecipeSourceError)) throw cause;
    expect(cause.kind).toBe(kind);
  }
};

describe("resolveTarballRecipeSource", () => {
  test("acquires through the session and resolves recipe.yml", async () => {
    await withTempRoot(async (dir) => {
      const bytes = await makeTarball({ "recipe.yml": VALID_RECIPE });
      const calls: string[] = [];
      await withRecipeSources(
        {
          root: join(dir, "sources"),
          archive: makeArchiveTransportForBytes(bytes, calls),
        },
        async ({ session }) => {
          const result = await resolveTarballRecipeSource({
            url: "https://example.test/recipe.tgz",
            sources: session,
            checksum: sha256(bytes),
          });
          expect(calls).toEqual(["https://example.test/recipe.tgz"]);
          expect(result.sha256).toBe(sha256(bytes));
          expect(result.manifestYaml).toContain("id: remote-recipe");
          expect(result.transport).toEqual({ kind: "archive", digest: sha256(bytes) });
        },
      );
    });
  });

  test("checksum hit reuses the cache without re-fetching", async () => {
    await withTempRoot(async (dir) => {
      const bytes = await makeTarball({ "recipe.yml": VALID_RECIPE });
      const digest = sha256(bytes);
      const storeRoot = join(dir, "sources");
      const { makeRecipeTestStateStore } = await import("../_support/recipe-source-session.ts");
      const stateStore = makeRecipeTestStateStore();
      const calls: string[] = [];
      await withRecipeSources(
        {
          root: storeRoot,
          stateStore,
          archive: makeArchiveTransportForBytes(bytes, calls),
        },
        async ({ session }) => {
          await resolveTarballRecipeSource({
            url: "https://example.test/recipe.tgz",
            sources: session,
            checksum: digest,
          });
        },
      );
      expect(calls).toHaveLength(1);
      await withRecipeSources(
        {
          root: storeRoot,
          stateStore,
          archive: {
            fetch: async () => {
              throw new Error("network should not be used");
            },
          },
        },
        async ({ session }) => {
          const result = await resolveTarballRecipeSource({
            url: "https://example.test/recipe.tgz",
            sources: session,
            checksum: digest,
          });
          expect(result.sha256).toBe(digest);
        },
      );
    });
  });

  test("checksum mismatch fails before extract", async () => {
    await withTempRoot(async (dir) => {
      const bytes = await makeTarball({ "recipe.yml": VALID_RECIPE });
      await withRecipeSources(
        {
          root: join(dir, "sources"),
          archive: makeArchiveTransportForBytes(bytes),
        },
        async ({ session }) => {
          await expectKind(
            resolveTarballRecipeSource({
              url: "https://example.test/recipe.tgz",
              sources: session,
              checksum: "0".repeat(64),
            }),
            "checksum-mismatch",
          );
        },
      );
    });
  });

  test("an archive without --checksum reports a coded warning with a display-safe source", async () => {
    await withTempRoot(async (dir) => {
      const bytes = await makeTarball({ "recipe.yml": VALID_RECIPE });
      const warnings: LandoCommandWarning[] = [];
      await withRecipeSources(
        {
          root: join(dir, "sources"),
          archive: makeArchiveTransportForBytes(bytes),
        },
        async ({ session }) => {
          await resolveTarballRecipeSource({
            url: "https://user:hunter2@example.test/recipe.tgz?token=abc",
            sources: session,
            onWarn: (warning) => {
              warnings.push(warning);
            },
          });
        },
      );
      expect(warnings).toEqual([
        {
          code: "LANDO_RECIPE_CHECKSUM_UNVERIFIED",
          message: `No --checksum supplied for tarball recipe https://example.test/recipe.tgz; downloaded SHA-256 is ${sha256(bytes)}.`,
          remediation: expect.any(String),
          context: { source: "https://example.test/recipe.tgz", sha256: sha256(bytes) },
        },
      ]);
    });
  });

  test("unverified decline aborts with checksum-unverified", async () => {
    await withTempRoot(async (dir) => {
      const bytes = await makeTarball({ "recipe.yml": VALID_RECIPE });
      await withRecipeSources(
        {
          root: join(dir, "sources"),
          archive: makeArchiveTransportForBytes(bytes),
        },
        async ({ session }) => {
          await expectKind(
            resolveTarballRecipeSource({
              url: "https://example.test/recipe.tgz",
              sources: session,
              confirmUnverified: async () => false,
            }),
            "checksum-unverified",
          );
        },
      );
    });
  });

  test("rejects path traversal in --path", async () => {
    await withTempRoot(async (dir) => {
      const bytes = await makeTarball({ "recipe.yml": VALID_RECIPE });
      await withRecipeSources(
        {
          root: join(dir, "sources"),
          archive: makeArchiveTransportForBytes(bytes),
        },
        async ({ session }) => {
          await expectKind(
            resolveTarballRecipeSource({
              url: "https://example.test/recipe.tgz",
              sources: session,
              path: "../escape",
              checksum: sha256(bytes),
            }),
            "subpath-invalid",
          );
        },
      );
    });
  });

  describe("over the real Downloader", () => {
    const url = "https://recipes.example.test/recipe.tgz";
    const redirectTo = (location: string) => new Response(null, { status: 302, headers: { location } });

    test("refuses a redirect to plain http before requesting it and publishes nothing", async () => {
      await withTempRoot(async (dir) => {
        const bytes = await makeTarball({ "recipe.yml": VALID_RECIPE });
        const hops: string[] = [];
        const archive = await downloaderArchiveTransport(
          (hop) => (hop === url ? redirectTo("http://recipes.example.test/recipe.tgz") : new Response(bytes)),
          hops,
        );
        await withRecipeSources({ root: join(dir, "sources"), archive }, async ({ root, session }) => {
          await expectKind(resolveTarballRecipeSource({ url, sources: session }), "download-failed");
          expect(hops).toEqual([url]);
          expect(existsSync(join(root, "archive", sha256(bytes)))).toBe(false);
        });
      });
    });

    test("names the requested file when its download fails", async () => {
      const archive = await downloaderArchiveTransport(() => new Response("gone", { status: 404 }), []);

      await expect(archive.fetch("https://downloads.example.test/tools/composer.phar")).rejects.toThrow(
        "Couldn't download composer.phar from https://downloads.example.test",
      );
    });

    test("follows a redirect to another https origin", async () => {
      await withTempRoot(async (dir) => {
        const bytes = await makeTarball({ "recipe.yml": VALID_RECIPE });
        const mirror = "https://mirror.example.test/recipe.tgz";
        const hops: string[] = [];
        const archive = await downloaderArchiveTransport(
          (hop) => (hop === url ? redirectTo(mirror) : new Response(bytes)),
          hops,
        );
        await withRecipeSources({ root: join(dir, "sources"), archive }, async ({ session }) => {
          const result = await resolveTarballRecipeSource({ url, sources: session, checksum: sha256(bytes) });
          expect(hops).toEqual([url, mirror]);
          expect(result.sha256).toBe(sha256(bytes));
        });
      });
    });
  });
});
