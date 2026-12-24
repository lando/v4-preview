import { AbsolutePath, AppId } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type ScratchHandle } from "@lando/sdk/services";
import { Effect } from "effect";
import { canonicalMissingAppRoot } from "../operations/app-mutation-lock.ts";
import { currentDataRoot } from "../operations/data-root-scope.ts";
import type { UnrecordedApp } from "../operations/logs.ts";
import { listLeftovers } from "../operations/owned-containers.ts";
import { runtimeOnline } from "../providers/runtime-observation.ts";

/**
 * The containers of a scratch app that no provider recorded, because its only start failed. No plan
 * names its provider, so the first installed one that holds its containers is used.
 */
export const unrecordedScratchApp = Effect.fn("Scratch.unrecordedApp")(function* ({ app }: ScratchHandle) {
  const registry = yield* RuntimeProviderRegistry;
  const root = AbsolutePath.make(yield* canonicalMissingAppRoot(app.root));
  const dataRoot = yield* currentDataRoot;
  const id = AppId.make(app.id);
  for (const providerId of yield* registry.list) {
    const found = yield* Effect.gen(function* () {
      const provider = yield* registry.select(providerId);
      if (!(yield* runtimeOnline(provider))) return undefined;
      const leftovers = yield* listLeftovers(
        { id, kind: "scratch", root, provider: providerId, identity: { dataRoot }, services: {} },
        provider,
      );
      return leftovers.length === 0
        ? undefined
        : ({ id, kind: "scratch", provider, leftovers } satisfies UnrecordedApp);
    }).pipe(Effect.catchTag("ProviderUnavailableError", () => Effect.succeed(undefined)));
    if (found !== undefined) return found;
  }
  return undefined;
});
