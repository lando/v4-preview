import { describe, expect, test } from "bun:test";
import { parseFileMarker } from "@lando/managed-file/marker";
import { makeTestManagedFileStore } from "@lando/managed-file/testing";
import { AbsolutePath, PortablePath } from "@lando/sdk/schema";
import type { Scope } from "effect";
import { Effect } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeLandoPluginContext } from "../../src/plugins/context.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { stubHttpClient } from "./stub-http-client.ts";

const run = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> => Effect.runPromise(effect);
const runScoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(effect));
const exit = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromiseExit(effect);

const pluginFile = (id: string, path: string) =>
  ({
    id,
    path: PortablePath.make(path),
    mode: "file" as const,
    format: "text" as const,
    content: { kind: "text" as const, value: "managed\n" },
  }) as const;

const pluginContext = (
  id: string,
  managedFileService: Parameters<typeof makeLandoPluginContext>[0]["managedFileService"],
) =>
  makeLandoPluginContext({
    id,
    managedFileService,
    privateFileAccess: ownerOnlyFileAccess,
    stateStore: makeTestStateStore().service,
    pluginStateRoot: AbsolutePath.make(`/tmp/lando-plugin-context/${id}`),
    httpClient: stubHttpClient(),
  });

describe("LandoPluginContext managed files ownership scoping", () => {
  test("a plugin's managed file carries its own owner id", async () => {
    const store = await run(makeTestManagedFileStore());
    const a = pluginContext("plugin-a", store.service);

    await runScoped(a.managedFiles.apply([pluginFile("a:cfg", "cfg.txt")]));

    expect(parseFileMarker("text", store.read("cfg.txt") ?? "")).toMatchObject({
      kind: "found",
      owner: "plugin-a",
    });
  });

  test("a plugin cannot plan an overwrite of another plugin's file", async () => {
    const store = await run(makeTestManagedFileStore());
    const a = pluginContext("plugin-a", store.service);
    const b = pluginContext("plugin-b", store.service);

    await runScoped(a.managedFiles.apply([pluginFile("a:cfg", "cfg.txt")]));

    const result = await run(
      b.managedFiles
        .plan([{ ...pluginFile("b:cfg", "cfg.txt"), onConflict: "overwrite" }])
        .pipe(Effect.result),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ManagedFileError", reason: "conflict", operation: "plan" },
    });
  });

  test("a plugin cannot apply over a path owned by another plugin", async () => {
    const store = await run(makeTestManagedFileStore());
    const a = pluginContext("plugin-a", store.service);
    const b = pluginContext("plugin-b", store.service);

    await runScoped(a.managedFiles.apply([pluginFile("a:cfg", "cfg.txt")]));
    const before = store.read("cfg.txt");

    const result = await exit(Effect.scoped(b.managedFiles.apply([pluginFile("b:cfg", "cfg.txt")])));
    expect(result._tag).toBe("Failure");
    expect(store.read("cfg.txt")).toBe(before);
  });

  test("a plugin cannot apply over another owner's path through an equivalent path spelling", async () => {
    const store = await run(makeTestManagedFileStore());
    const a = pluginContext("plugin-a", store.service);
    const b = pluginContext("plugin-b", store.service);

    await runScoped(a.managedFiles.apply([pluginFile("a:cfg", "cfg.txt")]));

    const result = await exit(
      Effect.scoped(
        b.managedFiles.apply([
          {
            ...pluginFile("b:cfg", "./cfg.txt"),
            marker: "a:cfg",
            onConflict: "overwrite",
            content: { kind: "text", value: "plugin-b overwrite\n" },
          },
        ]),
      ),
    );

    expect(result._tag).toBe("Failure");
    expect(store.read("cfg.txt")).toContain("managed\n");
    expect(store.read("cfg.txt")).not.toContain("plugin-b overwrite");
  });

  test("a plugin cannot remove another plugin's file", async () => {
    const store = await run(makeTestManagedFileStore());
    const a = pluginContext("plugin-a", store.service);
    const b = pluginContext("plugin-b", store.service);

    await runScoped(a.managedFiles.apply([pluginFile("a:cfg", "cfg.txt")]));

    const removed = await run(
      b.managedFiles.remove({ path: PortablePath.make("cfg.txt") }).pipe(Effect.result),
    );
    expect(removed).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ManagedFileError", reason: "conflict", operation: "remove" },
    });
    expect(parseFileMarker("text", store.read("cfg.txt") ?? "")).toMatchObject({ owner: "plugin-a" });
  });

  test("a plugin can manage its own files end to end", async () => {
    const store = await run(makeTestManagedFileStore());
    const a = pluginContext("plugin-a", store.service);

    await runScoped(a.managedFiles.apply([pluginFile("a:cfg", "cfg.txt")]));
    const removed = await run(a.managedFiles.remove({ path: "cfg.txt" as PortablePath }));

    expect(removed.entries).toHaveLength(1);
    expect(store.read("cfg.txt")).toBeNull();
  });

  test("plugin path spellings are normalized for planning and removal", async () => {
    const planStore = await run(makeTestManagedFileStore());
    const planPlugin = pluginContext("plugin-a", planStore.service);
    const plan = await run(planPlugin.managedFiles.plan([pluginFile("a:cfg", "./cfg.txt")]));

    expect(String(plan.entries[0]?.path)).toBe("cfg.txt");

    const removeStore = await run(makeTestManagedFileStore());
    const removePlugin = pluginContext("plugin-a", removeStore.service);
    await runScoped(removePlugin.managedFiles.apply([pluginFile("a:cfg", "cfg.txt")]));
    const removed = await run(removePlugin.managedFiles.remove({ path: "./cfg.txt" as PortablePath }));

    expect(removed.entries).toHaveLength(1);
    expect(removeStore.read("cfg.txt")).toBeNull();
  });

  test("an explicitly declared remove base is rejected without removing the file", async () => {
    const store = await run(makeTestManagedFileStore());
    const a = pluginContext("plugin-a", store.service);

    await runScoped(a.managedFiles.apply([pluginFile("a:cfg", "cfg.txt")]));

    const result = await exit(
      a.managedFiles.remove({ path: "cfg.txt" as PortablePath, base: "/other/app" } as unknown as {
        readonly path: PortablePath;
      }),
    );

    expect(result._tag).toBe("Failure");
    expect(store.read("cfg.txt")).not.toBeNull();
  });

  test("an explicitly declared foreign owner is rejected, not coerced", async () => {
    const store = await run(makeTestManagedFileStore());
    const a = pluginContext("plugin-a", store.service);

    const foreign = { ...pluginFile("a:cfg", "cfg.txt"), owner: "someone-else" };
    const result = await exit(
      Effect.scoped(a.managedFiles.apply([foreign as unknown as ReturnType<typeof pluginFile>])),
    );

    expect(result._tag).toBe("Failure");
    expect(store.read("cfg.txt")).toBeNull();
  });

  test("an explicitly declared base is rejected without creating a file", async () => {
    const store = await run(makeTestManagedFileStore());
    const a = pluginContext("plugin-a", store.service);

    const withBase = { ...pluginFile("a:cfg", "cfg.txt"), base: "/other/app" };
    const result = await exit(
      Effect.scoped(a.managedFiles.apply([withBase as unknown as ReturnType<typeof pluginFile>])),
    );

    expect(result._tag).toBe("Failure");
    expect(store.read("cfg.txt")).toBeNull();
  });

  test("plugin context supplies a host HttpClient that completes requests", async () => {
    // Given: a host-owned client double registered for one URL and a plugin context.
    const sources = new Map<string, Uint8Array>([
      ["https://plugin-context.test/ping", new TextEncoder().encode("pong")],
    ]);
    const httpClient = HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const body = sources.get(url.href) ?? sources.get(request.url);
        if (body === undefined) {
          return yield* Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, cause: "unserved" }),
            }),
          );
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response(new TextDecoder().decode(body), { status: 200 }),
        );
      }),
    );
    const store = await run(makeTestManagedFileStore());
    const ctx = makeLandoPluginContext({
      id: "plugin-http",
      managedFileService: store.service,
      privateFileAccess: ownerOnlyFileAccess,
      stateStore: makeTestStateStore().service,
      pluginStateRoot: AbsolutePath.make("/tmp/lando-plugin-context/plugin-http"),
      httpClient,
    });

    // When: the plugin issues a GET through ctx.httpClient.
    const body = await run(
      Effect.gen(function* () {
        const response = yield* ctx.httpClient.get("https://plugin-context.test/ping");
        return yield* response.text;
      }),
    );

    // Then: the request completes through the host-supplied client, not a silent stub.
    expect(body).toBe("pong");
  });
});
