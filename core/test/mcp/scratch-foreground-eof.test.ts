import { expect, test } from "bun:test";
import { McpRuntimeConfig, McpService } from "@lando/mcp/service";
import { startStdioClient, testAppGenerations } from "@lando/mcp/testing";
import { RedactionService } from "@lando/redaction/service";
import { AbsolutePath } from "@lando/sdk/schema";
import { ScratchAppService } from "@lando/sdk/services";
import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { builtInCommandEntries } from "../../src/cli/built-in-command-registry.ts";
import { mcpRegistryFromBuiltIns } from "../../src/cli/commands/meta/mcp.ts";
import { MCP_BUILT_IN_COMMAND_FACTS } from "../../src/cli/commands/meta/mcp-registry";
import { serviceLayer } from "../../src/mcp-command-executor";

const startId = "apps:scratch:start";
const id = "scratch-eof";
const handle = { id, app: { kind: "scratch", id, root: AbsolutePath.make("/tmp/scratch-eof") } } as const;

test("closing stdin ends a foreground scratch start with its result after the scratch is destroyed", async () => {
  // Given a scratch service whose foreground acquisition registers the scratch until its scope closes.
  const registered = new Set<string>();
  const unexpected = Effect.die(new Error("Expected only foreground acquisition"));
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const acquired = yield* Deferred.make<void>();
        const scratch = ScratchAppService.of({
          kind: "scratch",
          root: unexpected,
          ensureRoot: unexpected,
          synthesizeId: () => unexpected,
          paths: () => unexpected,
          acquire: (input) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                expect(input.detached).toBe(false);
                registered.add(id);
                return handle;
              }).pipe(Effect.tap(() => Deferred.succeed(acquired, undefined))),
              () =>
                Effect.sync(() => {
                  registered.delete(id);
                }),
            ),
          resolveById: () => unexpected,
          info: () => unexpected,
          list: () => unexpected,
          start: () => unexpected,
          stop: () => unexpected,
          destroy: () => unexpected,
          gc: () => unexpected,
        });
        const registry = mcpRegistryFromBuiltIns(
          builtInCommandEntries.filter(({ spec }) => spec.id === startId),
        );
        const services = serviceLayer.pipe(
          Layer.provide(
            Layer.succeed(McpRuntimeConfig, {
              builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
              cwd: process.cwd(),
              env: { ...process.env },
              commandEntries: registry.commandEntries,
              defaultAllowlist: [],
              apps: testAppGenerations(Layer.succeed(ScratchAppService, scratch)),
            }),
          ),
          Layer.provide(RedactionService.layer),
        );
        return yield* Effect.gen(function* () {
          const service = yield* McpService;
          const client = yield* startStdioClient(service.serve({ transport: "stdio", allow: [startId] }));
          const call = yield* client.sendRequest("tools/call", {
            name: startId,
            arguments: { flags: { fork: true } },
          });
          yield* Deferred.await(acquired);
          const whileRunning = [...registered];
          // When the client closes stdin while the scratch is held in the foreground.
          yield* client.close;
          return {
            whileRunning,
            response: yield* call.response,
            exit: yield* Fiber.await(client.fiber),
          };
        }).pipe(Effect.provide(services));
      }),
    ),
  );
  // Then the call returns its normal foreground result, the scratch is gone, and the session ends cleanly.
  expect(observed.whileRunning).toEqual([id]);
  expect(observed.response).toMatchObject({
    result: { isError: false, structuredContent: { ok: true, result: { handle: { id }, detached: false } } },
  });
  expect([...registered]).toEqual([]);
  expect(observed.exit).toEqual(Exit.void);
});
