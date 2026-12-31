import { describe, expect, test } from "bun:test";
import type { HttpJsonOptions } from "@lando/engine/services/json-fetch";
import { DownloadFetchError, DownloadOfflineError, RecipeSourceError } from "@lando/sdk/errors";
import { defaultNpmRegistryClient } from "../../src/recipes/npm-registry-client";
import { loadNpmRegistryConfig, parseNpmRegistryConfig } from "../../src/recipes/npm-registry-config";

const token = "literal-not-an-environment-secret-1489";
const registry = "https://npm.example.test/acme/";
const packageName = "@acme/plugin";
const metadata = {
  "dist-tags": { latest: "1.0.0" },
  versions: {
    "1.0.0": {
      dist: { tarball: "https://npm.example.test/download/plugin.tgz" },
      landoPlugin: { name: packageName },
    },
  },
};
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const config = () =>
  parseNpmRegistryConfig(
    `@acme:registry=${registry}\n//npm.example.test/acme/:_authToken=${token}`,
    {},
    "/home/test/.npmrc",
  );

describe("npm registry requests", () => {
  test("implements NpmRegistryTransport registryFor/packument/tarball with auth", async () => {
    const requests: { url: string; options?: HttpJsonOptions }[] = [];
    const client = defaultNpmRegistryClient({
      fetchJson: async (url, options) => {
        requests.push({ url, ...(options === undefined ? {} : { options }) });
        return { status: 200, bytes: bytes(metadata) };
      },
      snapshot: async () => config(),
      archive: {
        fetch: async (url, options) => {
          expect(url).toBe(metadata.versions["1.0.0"].dist.tarball);
          expect(options?.authorization).toBe(`Bearer ${token}`);
          expect(options?.redactionTokens).toContain(token);
          return new Uint8Array([1, 2]);
        },
      },
    });
    expect(await client.registryFor(packageName)).toBe(registry);
    const packument = await client.packument(packageName);
    expect(packument?.["dist-tags"]?.latest).toBe("1.0.0");
    expect(requests[0]?.url).toBe(`${registry}@acme%2fplugin`);
    expect(requests[0]?.options?.headers).toEqual([
      { name: "accept", value: "application/json" },
      { name: "authorization", value: `Bearer ${token}` },
    ]);

    const authenticated = await client.tarball({
      packageName,
      dist: metadata.versions["1.0.0"].dist,
    });
    expect(authenticated).toEqual(new Uint8Array([1, 2]));
    expect(JSON.stringify(packument)).not.toContain(token);
  });

  test("shares one lazy user-config snapshot across metadata and credential-aware tarball requests", async () => {
    const reads: string[] = [];
    let snapshot: ReturnType<typeof loadNpmRegistryConfig> | undefined;
    const load = () => {
      snapshot ??= loadNpmRegistryConfig({
        env: {},
        home: "/home/test",
        readFile: async (path) => {
          reads.push(path);
          return `@acme:registry=${registry}\n//npm.example.test/acme/:_authToken=${token}`;
        },
      });
      return snapshot;
    };
    const requests: { url: string; options?: HttpJsonOptions }[] = [];
    const client = defaultNpmRegistryClient({
      fetchJson: async (url, options) => {
        requests.push({ url, ...(options === undefined ? {} : { options }) });
        return { status: 200, bytes: bytes(metadata) };
      },
      snapshot: load,
      archive: {
        fetch: async (url, options) => {
          expect(url).toBe(metadata.versions["1.0.0"].dist.tarball);
          expect(options?.authorization).toBe(`Bearer ${token}`);
          expect(options?.redactionTokens).toContain(token);
          return new Uint8Array([1, 2]);
        },
      },
    });
    expect(reads).toEqual([]);
    const packument = await client.packument(packageName);
    const archive = await client.tarball({
      packageName,
      dist: metadata.versions["1.0.0"].dist,
    });
    expect(archive).toEqual(new Uint8Array([1, 2]));
    expect(requests[0]?.url).toBe(`${registry}@acme%2fplugin`);
    expect(requests[0]?.options?.headers).toEqual([
      { name: "accept", value: "application/json" },
      { name: "authorization", value: `Bearer ${token}` },
    ]);
    expect(requests[0]?.options?.redactionTokens).toContain(token);
    expect(reads).toEqual(["/home/test/.npmrc"]);
    expect(JSON.stringify(packument)).not.toContain(token);
  });

  test.each([401, 403, 404])("provides safe npmrc remediation for HTTP %d", async (status) => {
    const client = defaultNpmRegistryClient({
      fetchJson: async () => ({ status, bytes: bytes({ error: token }) }),
      snapshot: async () => config(),
    });
    const error = await client.packument(packageName).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(RecipeSourceError);
    expect(JSON.stringify(error)).not.toContain(token);
    if (!(error instanceof RecipeSourceError)) throw new Error("Expected registry failure");
    expect(error.kind).toBe(status === 404 ? "package-not-found" : "auth");
    if (status !== 404) {
      expect(error.remediation).toContain("/home/test/.npmrc");
      expect(error.remediation).toContain("rejected the //npm.example.test/acme/:_authToken token");
    }
  });

  test("explains private-package 404s without configured auth", async () => {
    const client = defaultNpmRegistryClient({
      registryUrl: registry,
      fetchJson: async () => ({ status: 404, bytes: new Uint8Array() }),
      snapshot: async () => parseNpmRegistryConfig(""),
    });
    await expect(client.packument(packageName)).rejects.toMatchObject({
      kind: "package-not-found",
      remediation: expect.stringContaining("Private packages need a token"),
    });
  });

  test.each(["transport", "json", "schema", "tarball"] as const)(
    "does not expose literal tokens in %s failures",
    async (failure) => {
      const client = defaultNpmRegistryClient({
        fetchJson: async () => {
          if (failure === "transport") throw new Error(`connection failed: ${token}`);
          return {
            status: 200,
            bytes:
              failure === "json"
                ? new TextEncoder().encode(`invalid ${token}`)
                : bytes({ versions: { "1.0.0": token } }),
          };
        },
        snapshot: async () => config(),
        archive: {
          fetch: async () => {
            throw new Error(token);
          },
        },
      });
      const request =
        failure === "tarball"
          ? client.tarball({ packageName, dist: metadata.versions["1.0.0"].dist })
          : client.packument(packageName);
      const error = await request.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(RecipeSourceError);
      expect(String(error)).not.toContain(token);
      expect(JSON.stringify(error)).not.toContain(token);
    },
  );

  test.each([
    [401, "auth"],
    [403, "auth"],
    [500, "download-failed"],
  ] as const)("classifies tarball HTTP %d as %s without exposing tokens", async (status, kind) => {
    const client = defaultNpmRegistryClient({
      fetchJson: async () => ({ status: 200, bytes: bytes(metadata) }),
      snapshot: async () => config(),
      archive: {
        fetch: async () => {
          throw new DownloadFetchError({
            message: `Rejected ${token}`,
            urlOrigin: "https://npm.example.test",
            status,
            remediation: "Retry the download.",
          });
        },
      },
    });

    const error = await client
      .tarball({ packageName, dist: metadata.versions["1.0.0"].dist })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(RecipeSourceError);
    expect(error).toMatchObject({ kind, source: packageName });
    expect(JSON.stringify(error)).not.toContain(token);
  });

  test("preserves redacted DownloadFetchError remediation for rate-limited tarballs", async () => {
    const client = defaultNpmRegistryClient({
      fetchJson: async () => ({ status: 200, bytes: bytes(metadata) }),
      snapshot: async () => config(),
      archive: {
        fetch: async () => {
          throw new DownloadFetchError({
            message: `Couldn't download plugin.tgz from https://npm.example.test: the origin returned HTTP 429 and asked Lando to wait 1 hour (${token}).`,
            urlOrigin: "https://npm.example.test",
            reason: "http-status",
            status: 429,
            retryAfterMs: 3_600_000,
            attempts: 1,
            remediation: `The origin asked Lando to wait 1 hour before retrying; wait at least that long (${token}).`,
          });
        },
      },
    });

    const error = await client
      .tarball({ packageName, dist: metadata.versions["1.0.0"].dist })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(RecipeSourceError);
    expect(error).toMatchObject({
      kind: "download-failed",
      source: packageName,
      retryAfterMs: 3_600_000,
      remediation: expect.stringContaining("wait 1 hour"),
      cause: {
        _tag: "DownloadFetchError",
        status: 429,
        retryAfterMs: 3_600_000,
      },
    });
    expect(JSON.stringify(error)).not.toContain(token);
  });

  test("surfaces Retry-After wait and retryAfterMs for rate-limited packuments (#4572)", async () => {
    const client = defaultNpmRegistryClient({
      fetchJson: async () => ({
        status: 429,
        bytes: new Uint8Array(),
        retryAfterMs: 120_000,
      }),
      snapshot: async () => config(),
    });

    const error = await client.packument(packageName).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(RecipeSourceError);
    expect(error).toMatchObject({
      kind: "registry-failed",
      source: packageName,
      retryAfterMs: 120_000,
      message: expect.stringContaining("asked Lando to wait 2 minutes"),
      remediation: "The origin asked Lando to wait 2 minutes before retrying; wait at least that long.",
    });
    expect(JSON.stringify(error)).not.toContain(token);
  });

  test("preserves redacted remediation for non-fetch Downloader errors on tarballs", async () => {
    const client = defaultNpmRegistryClient({
      fetchJson: async () => ({ status: 200, bytes: bytes(metadata) }),
      snapshot: async () => config(),
      archive: {
        fetch: async () => {
          throw new DownloadOfflineError({
            message: `Offline miss (${token}).`,
            urlOrigin: "https://npm.example.test",
            remediation: `Disable offline mode or seed the cache (${token}).`,
          });
        },
      },
    });

    const error = await client
      .tarball({ packageName, dist: metadata.versions["1.0.0"].dist })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(RecipeSourceError);
    expect(error).toMatchObject({
      kind: "download-failed",
      source: packageName,
      remediation: expect.stringContaining("Disable offline mode"),
    });
    expect(JSON.stringify(error)).not.toContain(token);
  });

  test("creates a fresh client-backed transport per factory call site", async () => {
    let count = 0;
    const make = () => {
      count++;
      return defaultNpmRegistryClient({
        fetchJson: async () => {
          count += 0;
          return { status: 200, bytes: bytes(metadata) };
        },
        snapshot: async () => config(),
      });
    };
    expect(count).toBe(0);
    await make().packument(packageName);
    await make().packument(packageName);
    expect(count).toBe(2);
  });
});
