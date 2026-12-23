import { expect, test } from "bun:test";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { makeMcpAllowPolicy } from "@lando/mcp/catalog";
import { McpRuntimeConfig, McpService } from "@lando/mcp/service";
import { startStdioClient, testAppGenerations } from "@lando/mcp/testing";
import { RedactionService } from "@lando/redaction/service";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import type { CommandContribution } from "@lando/sdk/schema";
import { CommandConfirmation } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { mcpRegistryWithPlugins } from "../../src/cli/commands/meta/mcp-plugins";
import { MCP_BUILT_IN_COMMAND_FACTS } from "../../src/cli/commands/meta/mcp-registry";
import { serviceLayer } from "../../src/mcp-command-executor";
import { pluginFixtureGraph } from "./plugin-fixture";

interface PluginCommand {
  readonly source: "bundled" | "user";
  readonly destructive: NonNullable<CommandContribution["destructive"]>;
  /** Whether the command itself asks before it deletes. */
  readonly asks: boolean;
}

const fixture = ({ source, destructive, asks }: PluginCommand) => {
  let executions = 0;
  let started = 0;
  const spec: ExecutableCommandSpec = {
    id: "fixture:reset",
    summary: "Destroy the fixture data.",
    namespace: "fixture",
    bootstrap: "app",
    flags: { purge: { type: "boolean" } },
    resultSchema: Schema.Struct({ executions: Schema.Number }),
    run: () => {
      started += 1;
      return Effect.gen(function* () {
        if (asks) {
          const confirmation = yield* CommandConfirmation;
          yield* confirmation.require({ message: "Drop table users?", steps: ["drop users"] });
        }
        return { executions: ++executions };
      });
    },
  };
  const layer = Layer.unwrap(
    mcpRegistryWithPlugins(
      { commandEntries: [] },
      makeMcpAllowPolicy({ defaults: [], allow: [spec.id] }),
    ).pipe(
      Effect.provideService(
        PluginContributionGraph,
        pluginFixtureGraph(spec, { mcpAllowed: false, source, destructive }),
      ),
      Effect.map((registry) =>
        serviceLayer.pipe(
          Layer.provide(
            Layer.succeed(McpRuntimeConfig, {
              builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
              cwd: process.cwd(),
              env: { ...process.env },
              commandEntries: registry.commandEntries,
              defaultAllowlist: [],
              apps: testAppGenerations(),
            }),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provide(RedactionService.layer));
  return { spec, layer, executions: () => executions, started: () => started };
};

/** Call the command as a client that answers every elicitation the same way. */
const callAnswering = (
  host: ReturnType<typeof fixture>,
  accepted: boolean,
  flags: Readonly<Record<string, boolean>> = {},
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(service.serve({ transport: "stdio", allow: [host.spec.id] }), {
          elicitation: {},
        });
        const questions: unknown[] = [];
        const call = yield* client.sendRequest("tools/call", { name: host.spec.id, arguments: { flags } });
        yield* Effect.forkScoped(
          Effect.gen(function* () {
            while (true) {
              const message = yield* client.next;
              if (message.method !== "elicitation/create") continue;
              questions.push(message.params);
              if (typeof message.id !== "string" && typeof message.id !== "number")
                throw new Error("Expected reverse request id");
              yield* client.send({
                jsonrpc: "2.0",
                id: message.id,
                result: accepted ? { action: "accept", content: { confirm: true } } : { action: "decline" },
              });
            }
          }),
        );
        return { response: yield* call.response, questions };
      }),
    ).pipe(Effect.provide(host.layer)),
  );

const beforeRun = "Destroy the fixture data. Run fixture:reset?";
const ownQuestion = "Drop table users?";

test.each([
  // An external command is asked about before it runs, whatever it declares or forgets to ask.
  { source: "user", destructive: true, asks: false, question: beforeRun },
  { source: "user", destructive: "when-needed", asks: false, question: beforeRun },
  { source: "user", destructive: "when-needed", asks: true, question: beforeRun },
  // A reviewed bundled command asks its own, more specific question.
  { source: "bundled", destructive: "when-needed", asks: true, question: ownQuestion },
] as const)(
  "a destructive plugin command gets one elicitation and obeys its answer: %j",
  async ({ question, ...plugin }) => {
    for (const accepted of [true, false]) {
      // Given
      const host = fixture(plugin);
      // When
      const { response, questions } = await callAnswering(host, accepted);
      // Then
      expect(questions).toEqual([expect.objectContaining({ message: expect.stringContaining(question) })]);
      expect(response).toMatchObject({
        result: {
          isError: !accepted,
          structuredContent: accepted
            ? { ok: true, result: { executions: 1 } }
            : { ok: false, error: { _tag: "CommandConfirmationError", reason: "declined" } },
        },
      });
      expect(host.executions()).toBe(accepted ? 1 : 0);
      if (question === beforeRun) expect(host.started()).toBe(accepted ? 1 : 0);
    }
  },
);

test("a bundled command that finds nothing to delete completes without an elicitation", async () => {
  const host = fixture({ source: "bundled", destructive: "when-needed", asks: false });
  const { response, questions } = await callAnswering(host, false);
  expect(questions).toEqual([]);
  expect(response).toMatchObject({ result: { isError: false } });
});

test("an external command unlocked by its own flag previews without a question", async () => {
  const plugin = { source: "user", destructive: { acknowledgeWith: "purge" }, asks: false } as const;
  const preview = await callAnswering(fixture(plugin), false);
  expect(preview.questions).toEqual([]);
  expect(preview.response).toMatchObject({ result: { isError: false } });
  const acknowledged = await callAnswering(fixture(plugin), false, { purge: true });
  expect(acknowledged.questions).toEqual([]);
  expect(acknowledged.response).toMatchObject({ result: { isError: false } });
});
