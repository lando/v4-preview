import type { RootOverrides } from "@lando/paths";
import type { AgentSocketKind, AppRef } from "@lando/sdk/schema";
import { Effect } from "effect";
import { terminateOwnedAgentRelayWorker } from "./worker-state.ts";

export const cleanupAgentRelayState = Effect.fnUntraced(
  function* (app: Pick<AppRef, "id" | "root">, paths: RootOverrides | undefined, kind: AgentSocketKind) {
    yield* terminateOwnedAgentRelayWorker(app, {
      kind,
      ...(paths === undefined ? {} : { paths }),
    });
  },
  Effect.catch(() => Effect.void),
);
