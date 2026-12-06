import { expect, test } from "bun:test";
import type { McpAppGeneration } from "@lando/mcp/apps";
import { McpService } from "@lando/mcp/service";
import { startStdioClient } from "@lando/mcp/testing";
import { Context, Effect, Fiber, Schema } from "effect";
import { serverLayer } from "./server";

const pluginGeneration = (id: string): McpAppGeneration => ({
  key: process.cwd(),
  context: Context.makeUnsafe<unknown>(new Map()),
  commands: new Map([
    [
      id,
      {
        _tag: "Eligible",
        entry: {
          kind: "command" as const,
          spec: {
            id,
            summary: "Plugin owner",
            resultSchema: Schema.String,
            run: () => Effect.succeed("plugin"),
          },
          plugin: { name: "@example/fixture", source: "external" },
        },
      },
    ],
  ]),
});

const listedTools = (id: string, toolingClaims: readonly string[]) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const catalog = yield* service.catalog({ tooling: true, allow: [id] });
        const client = yield* startStdioClient(
          service.serve({ transport: "stdio", tooling: true, allow: [id] }),
        );
        const listing = Schema.decodeUnknownSync(
          Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
        )((yield* client.request("tools/list")).result);
        yield* client.close;
        yield* Fiber.join(client.fiber);
        return {
          catalog: catalog.tools.map((tool) => tool.toolId),
          listed: listing.tools.map((tool) => tool.name),
        };
      }).pipe(
        Effect.provide(
          serverLayer({
            toolingClaims,
            apps: Effect.succeed({ acquire: () => Effect.succeed(pluginGeneration(id)) }),
          }),
        ),
      ),
    ),
  );

test("an internal or disabled task keeps its id from a same-id plugin, as in dispatch", async () => {
  // Given a plugin app:deploy and an app index whose deploy task is never a tool
  // When the catalog and tools/list project the session
  const claimed = await listedTools("app:deploy", ["app:deploy"]);
  const unclaimed = await listedTools("app:deploy", []);
  // Then the plugin is no tool while the task holds the id, and is one when no task does
  expect(claimed).toEqual({ catalog: [], listed: [] });
  expect(unclaimed).toEqual({ catalog: ["app:deploy"], listed: ["app:deploy"] });
});
