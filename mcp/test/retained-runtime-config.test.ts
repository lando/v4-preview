import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ConfigLayer from "@lando/engine/services/config";
import { testAppGenerations } from "@lando/mcp/testing";
import { ConfigService } from "@lando/sdk/services";
import { Effect, Fiber, Layer, Schema } from "effect";
import { serverLayer, startServer } from "./server";

test("retained MCP runtime keeps its startup global config until restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-mcp-config-"));
  const configFile = join(root, "config.yml");
  const writeConfig = (domain: string) => writeFile(configFile, `router:\n  defaultDomain: ${domain}\n`);
  const configLayer = ConfigLayer.layerWith({
    env: {},
    sources: { user: true, env: false },
    rootOverrides: {
      userConfRoot: root,
      userDataRoot: join(root, "data"),
      userCacheRoot: join(root, "cache"),
    },
  }).pipe(Layer.orDie);
  const entry = {
    kind: "command" as const,
    spec: {
      id: "config:default-domain",
      summary: "Read the global default domain",
      resultSchema: Schema.Unknown,
      run: () =>
        Effect.flatMap(ConfigService, (config) =>
          Effect.map(config.get("router"), (router) => router?.defaultDomain),
        ),
    },
  };
  const runSession = (domains: readonly string[]) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* startServer();
          const replies = [yield* client.request("tools/call", { name: entry.spec.id })];
          for (const domain of domains) {
            yield* Effect.promise(() => writeConfig(domain));
            replies.push(yield* client.request("tools/call", { name: entry.spec.id }));
          }
          yield* client.close;
          yield* Fiber.join(client.fiber);
          return replies;
        }),
      ).pipe(
        Effect.provide(
          serverLayer({
            cwd: root,
            commandEntries: [entry],
            defaultAllowlist: [entry.spec.id],
            apps: testAppGenerations(configLayer),
          }),
        ),
      ),
    );
  try {
    await writeConfig("first.example.test");
    const retained = await runSession(["second.example.test"]);
    const restarted = await runSession([]);
    const repliedWith = (result: string) => ({
      result: { isError: false, structuredContent: { ok: true, result } },
    });
    expect(retained).toMatchObject([repliedWith("first.example.test"), repliedWith("first.example.test")]);
    expect(restarted).toMatchObject([repliedWith("second.example.test")]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
