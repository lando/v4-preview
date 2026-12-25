import * as LandoEventService from "@lando/engine/services/event-service";
import type { McpAppGenerationsSource } from "@lando/mcp/apps";
import type { McpCommandEntry } from "@lando/mcp/registry";
import { testAppGenerations } from "@lando/mcp/testing";
import { Effect, Schema } from "effect";
import { serverLayer, startServer } from "./server";

type CommandEntry = Extract<McpCommandEntry, { readonly kind: "command" }>;

const CallResult = Schema.Struct({
  result: Schema.Struct({
    content: Schema.Array(Schema.Struct({ text: Schema.String })),
    isError: Schema.Boolean,
    structuredContent: Schema.Struct({
      ok: Schema.Boolean,
      warnings: Schema.Array(Schema.Unknown),
    }),
  }),
});

export const callResult = (response: unknown) => Schema.decodeUnknownSync(CallResult)(response).result;

export class FixtureFailure extends Schema.TaggedError<FixtureFailure>()("FixtureFailure", {
  message: Schema.String,
  remediation: Schema.String,
}) {}

export const serve = <A>(
  entries: ReadonlyArray<CommandEntry>,
  body: (client: Effect.Success<ReturnType<typeof startServer>>) => Effect.Effect<A, unknown>,
  options?: {
    readonly apps?: McpAppGenerationsSource;
    readonly secrets?: readonly string[];
  },
) =>
  Effect.scoped(Effect.flatMap(startServer({}, 2), body)).pipe(
    Effect.provide(
      serverLayer(
        {
          commandEntries: entries,
          defaultAllowlist: entries.map((entry) => entry.spec.id),
          apps: options?.apps ?? testAppGenerations(LandoEventService.layerRuntime),
        },
        options?.secrets,
      ),
    ),
  );
