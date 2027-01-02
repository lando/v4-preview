import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { link, mkdir, mkdtemp, realpath, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { layer as downloaderLayer } from "@lando/http-client/downloader";
import { layerWith } from "@lando/http-client/live";
import { DownloadPersistError, RecipeSourceError } from "@lando/sdk/errors";
import type { DownloadResult, LandoCommandWarning } from "@lando/sdk/schema";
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

type DownloadHandoff = (result: DownloadResult, path: string) => Promise<DownloadResult>;

/** The real Downloader-backed archive transport over a fake fetch that answers each URL from `answer`. */
const downloaderArchiveTransport = async (
  answer: (url: string) => Response,
  hops: string[],
  afterDownload?: DownloadHandoff,
) => {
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
  if (!afterDownload) return makeArchiveTransport(downloader);
  return makeArchiveTransport({
    ...downloader,
    download: (request) =>
      downloader.download(request).pipe(
        Effect.flatMap((result) =>
          Effect.promise(() => {
            if (!result.path) throw new Error("Expected a file download");
            return afterDownload(result, result.path);
          }),
        ),
      ),
  });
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

    const body = "original";
    const handoff = async (change: DownloadHandoff, content = body) => {
      const directories: string[] = [];
      const archive = await downloaderArchiveTransport(
        () => new Response(content),
        [],
        async (result, path) => {
          const changed = await change(result, path);
          directories.push(dirname(path));
          return changed;
        },
      );
      return {
        archive,
        expectCleanup: () => {
          expect(directories).toHaveLength(1);
          expect(directories.some((dir) => existsSync(dir))).toBe(false);
        },
      };
    };
    const cases: Record<string, DownloadHandoff> = {
      "equal-size rewrite": async (result, path) => {
        await writeFile(path, "modified");
        return result;
      },
      truncation: async (result, path) => {
        await writeFile(path, "short");
        return result;
      },
      growth: async (result, path) => {
        await writeFile(path, "original plus more");
        return result;
      },
      "missing download directory": async (result, path) => {
        await rm(dirname(path), { recursive: true });
        return result;
      },
      "wrong requested URL": async (result) => ({ ...result, url: `${url}.other` }),
      "wrong digest": async (result) => ({ ...result, sha256: "0".repeat(64) }),
      "invalid size": async (result) => ({ ...result, sizeBytes: -1 }),
      "memory receipt": async (result) => ({ ...result, kind: "memory" }),
      "unexpected destination": async (result, path) => {
        const other = `${path}.other`;
        await writeFile(other, body);
        return { ...result, path: other };
      },
      "multiply linked file": async (result, path) => {
        await link(path, `${path}.link`);
        return result;
      },
      "symlink to identical bytes": async (result, path) => {
        const target = `${path}.target`;
        await writeFile(target, body);
        await rm(path);
        await symlink(target, path, "file");
        return result;
      },
    };
    for (const [name, change] of Object.entries(cases)) {
      test(`rejects ${name} and cleans up the download directory`, async () => {
        const { archive, expectCleanup } = await handoff(change);
        await expect(archive.fetch(url)).rejects.toBeInstanceOf(DownloadPersistError);
        expectCleanup();
      });
    }

    test("refuses a replacement directory and leaves it untouched", async () => {
      await withTempRoot(async (root) => {
        let replacement: string | undefined;
        const { archive } = await handoff(async (result, path) => {
          const directory = dirname(path);
          await rename(directory, join(root, "original"));
          await mkdir(directory);
          replacement = directory;
          await writeFile(path, body);
          return result;
        });
        try {
          await expect(archive.fetch(url)).rejects.toBeInstanceOf(DownloadPersistError);
          expect(replacement !== undefined && existsSync(join(replacement, "recipe.tgz"))).toBe(true);
        } finally {
          if (replacement) await rm(replacement, { recursive: true, force: true });
        }
      });
    });

    test("returns owned bytes after removing the temporary download", async () => {
      const payload = `${"a".repeat(65536)}b`;
      const { archive, expectCleanup } = await handoff(
        async ({ path: _path, ...receipt }) => receipt,
        payload,
      );
      const bytes = await archive.fetch(url);
      expectCleanup();
      expect(bytes).toEqual(new TextEncoder().encode(payload));
    });

    test("cancellation at the download handoff removes the temporary file", async () => {
      const controller = new AbortController();
      const { archive, expectCleanup } = await handoff(async (result) => {
        controller.abort();
        return result;
      });
      const failure = await archive
        .fetch(url, { signal: controller.signal })
        .catch((error: unknown) => error);
      expect(controller.signal.aborted).toBe(true);
      expect(failure).toBe(controller.signal.reason);
      expectCleanup();
    });

    test("preserves the caller's abort reason during a multi-chunk capture and releases the stage", async () => {
      const controller = new AbortController();
      const { signal } = controller;
      const check = signal.throwIfAborted.bind(signal);
      const { archive, expectCleanup } = await handoff(async (result) => {
        let checks = 0;
        signal.throwIfAborted = () => {
          if (++checks === 3) controller.abort();
          check();
        };
        return result;
      }, "x".repeat(65537));
      const failure = await archive.fetch(url, { signal }).catch((error: unknown) => error);
      expectCleanup();
      expect(signal.aborted).toBe(true);
      expect(failure).toBe(signal.reason);
    });

    for (const condition of ["zero inode", "junction", "junction after download"] as const) {
      test(`refuses and leaves the stage untouched on observing a ${condition}`, async () => {
        const hops: string[] = [];
        const archive = await downloaderArchiveTransport(() => new Response(body), hops);
        const original = fs.lstat;
        let stage: string | undefined;
        try {
          using _stats = spyOn(fs, "lstat").mockImplementation((async (path, options) => {
            const entry = await original(path, options);
            if (
              typeof path === "string" &&
              path.startsWith(join(tmpdir(), "lando-archive-fetch-")) &&
              entry.isDirectory() &&
              (condition !== "junction after download" || hops.length > 0)
            ) {
              stage = path;
              if (condition === "zero inode") entry.ino = 0n;
              else entry.isSymbolicLink = () => true;
            }
            return entry;
          }) as typeof fs.lstat);
          await expect(archive.fetch(url)).rejects.toBeInstanceOf(DownloadPersistError);
          expect(hops).toEqual(condition === "junction after download" ? [url] : []);
          expect(stage !== undefined && existsSync(stage)).toBe(true);
        } finally {
          if (stage && existsSync(stage)) {
            await rm(join(stage, "recipe.tgz"), { force: true });
            await rmdir(stage);
          }
        }
      });
    }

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
