import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Stream } from "effect";
import { makeSocketDockerApiClient } from "../src/docker/api-client.ts";
import { PODMAN_STORAGE_IDENTITY_VOLUME, makePodmanStorageIdentity } from "../src/podman/storage-identity.ts";
import { guardApprovedStorage, makeProviderStoragePlacement } from "../src/provider-storage-placement.ts";
import type { SocketHttpConnection } from "../src/transport.ts";

const ctx = { providerId: "docker", remediation: "Start Docker.", env: {} };
const markerPath = `/volumes/${PODMAN_STORAGE_IDENTITY_VOLUME}` as const;
const removal = { method: "DELETE", path: "/volumes/shared-name" } as const;

interface StorageOptions {
  readonly replaceOnRemoval?: boolean;
  readonly minimum?: "1.43" | "1.44";
}

const withFakeStorage = async <A>(
  options: StorageOptions,
  run: (fixture: ReturnType<typeof fakeStorage>) => Promise<A>,
): Promise<A> => {
  const root = await mkdtemp(join(tmpdir(), "lando-docker-storage-"));
  try {
    return await run(fakeStorage(join(root, "engine.sock"), options));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const fakeStorage = (endpoint: string, { replaceOnRemoval = false, minimum = "1.43" }: StorageOptions) => {
  const original = { uuid: "10000000-0000-4000-8000-000000000001", hasVolume: true };
  const replacement = { uuid: "10000000-0000-4000-8000-000000000002", hasVolume: true };
  let store = original;
  let min = minimum;
  const attempts: string[] = [];
  const responseFor = (method: string, path: string): readonly [number, string] => {
    if (method === "DELETE" && path.endsWith(removal.path)) {
      attempts.push(path);
      if (replaceOnRemoval) store = replacement;
    }
    if ((store === replacement || min === "1.44") && path.startsWith("/v1.43/")) {
      return [
        400,
        JSON.stringify({ message: "client version 1.43 is too old. Minimum supported API version is 1.44" }),
      ];
    }
    if (method === "GET" && path.endsWith(markerPath)) {
      return [
        200,
        JSON.stringify({
          Name: PODMAN_STORAGE_IDENTITY_VOLUME,
          Driver: "local",
          Options: {},
          Labels: {
            "dev.lando.storage-identity-version": "1",
            "dev.lando.storage-identity": store.uuid,
          },
        }),
      ];
    }
    if (method === "DELETE" && path.endsWith(removal.path)) {
      store.hasVolume = false;
      return [204, ""];
    }
    return [404, ""];
  };
  const connect = async (): Promise<SocketHttpConnection> => {
    let response = "";
    return {
      write(data) {
        const [method = "", path = ""] = data.toString().split(" ");
        const [status, body] = responseFor(method, path);
        response = `HTTP/1.1 ${status} Test\r\nApi-Version: 1.52\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
      },
      async *[Symbol.asyncIterator]() {
        yield new TextEncoder().encode(response);
      },
      end() {},
      destroy() {},
    };
  };
  const client = makeSocketDockerApiClient(endpoint, ctx, { env: {} }, connect);
  const source = makePodmanStorageIdentity(client, endpoint, ctx);
  return {
    client,
    source,
    original,
    replacement,
    attempts,
    raiseApiMinimum: () => {
      min = "1.44";
    },
  };
};

test("a buffered write is not replayed to replacement storage after a version rejection", async () => {
  await withFakeStorage({ replaceOnRemoval: true }, async ({ client, source, replacement, attempts }) => {
    const expected = await Effect.runPromise(source.read());
    if (expected === undefined) throw new Error("expected the original marker");
    const storage = makeProviderStoragePlacement({ ctx, podmanStorage: source });
    const request = storage?.guardApi(client).request;
    if (storage === undefined || request === undefined) throw new Error("expected a guarded request");
    const write = storage.bind(expected, request(removal));

    const response = await Effect.runPromise(write);
    expect(replacement.hasVolume).toBe(true);
    expect(response.status).toBe(400);
    expect(attempts).toEqual(["/v1.43/volumes/shared-name"]);

    // An explicit new attempt crosses the guard again and sees the replacement marker.
    expect(await Effect.runPromise(Effect.flip(write))).toMatchObject({
      _tag: "ProviderUnavailableError",
      operation: "storage-identity",
    });
    expect(attempts).toHaveLength(1);
  });
});

test("a streamed write is not replayed to replacement storage after a version rejection", async () => {
  await withFakeStorage({ replaceOnRemoval: true }, async ({ client, source, replacement, attempts }) => {
    const expected = await Effect.runPromise(source.read());
    if (expected === undefined) throw new Error("expected the original marker");
    const stream = guardApprovedStorage(client, {
      providerId: ctx.providerId,
      expected,
      read: source.read().pipe(Effect.catch(() => Effect.succeed(undefined))),
    }).stream;
    if (stream === undefined) throw new Error("expected a guarded stream");

    const failure = await Effect.runPromise(Stream.runDrain(stream(removal)).pipe(Effect.flip));
    expect(failure.details).toMatchObject({ status: 400 });
    expect(replacement.hasVolume).toBe(true);
    expect(attempts).toEqual(["/v1.43/volumes/shared-name"]);
  });
});

test("a legitimate Docker write still negotiates when no storage guard is present", async () => {
  await withFakeStorage({ minimum: "1.44" }, async ({ client, original }) => {
    if (client.request === undefined) throw new Error("expected a request client");
    const response = await Effect.runPromise(client.request(removal));
    expect(response.status).toBe(204);
    expect(original.hasVolume).toBe(false);
  });
});

test("a storage marker read still negotiates when used as the write guard", async () => {
  await withFakeStorage({}, async ({ client, source, original, raiseApiMinimum }) => {
    const expected = await Effect.runPromise(source.read());
    if (expected === undefined) throw new Error("expected the original marker");
    raiseApiMinimum();
    const request = guardApprovedStorage(client, {
      providerId: ctx.providerId,
      expected,
      read: source.read().pipe(Effect.catch(() => Effect.succeed(undefined))),
    }).request;
    if (request === undefined) throw new Error("expected a guarded request");
    const response = await Effect.runPromise(request(removal));
    expect(response.status).toBe(204);
    expect(original.hasVolume).toBe(false);
  });
});
