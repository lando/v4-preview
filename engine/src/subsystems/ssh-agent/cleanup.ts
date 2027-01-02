import type { RootOverrides } from "@lando/paths";
import type { AgentSocketKind, AppRef } from "@lando/sdk/schema";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { type AgentRelayCleanupIntent, terminateOwnedAgentRelayWorker } from "./worker-state.ts";

export const cleanupAgentRelayState = Effect.fnUntraced(
  function* (
    app: Pick<AppRef, "id" | "root">,
    paths: RootOverrides | undefined,
    kind: AgentSocketKind,
    intent: AgentRelayCleanupIntent,
  ) {
    const privateFileAccess = yield* PrivateFileAccessService;
    yield* terminateOwnedAgentRelayWorker(
      app,
      {
        kind,
        privateFileAccess,
        preserveRetained: intent === "retire",
        ...(paths === undefined ? {} : { paths }),
      },
      intent,
    );
  },
  Effect.catch(() => Effect.void),
);
