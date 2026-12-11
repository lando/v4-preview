// Constrained context plugins receive instead of internal core objects.
// `stateStore` is pre-rooted to `<userDataRoot>/plugins/<plugin-id>/` by the
// host; `httpClient` is the host-owned Effect HttpClient for outbound HTTP.

import { EventError } from "@lando/sdk/errors";
import type { RenderEvent } from "@lando/sdk/events";
import type { PluginManagedFiles } from "@lando/sdk/plugins";
import type { AbsolutePath } from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import { Effect } from "effect";
import type * as HttpClient from "effect/http/HttpClient";

import { type PluginStateStore, makePluginStateStore } from "./context-state.ts";

export type { PluginManagedFiles };

/** Constrained context a plugin receives at runtime. */
export interface LandoPluginContext {
  readonly id: string;
  readonly managedFiles: PluginManagedFiles;
  readonly stateStore: PluginStateStore;
  /**
   * Host-owned Effect `HttpClient` for outbound HTTP. Supplied by the host
   * context builder from the real runtime client — never an inert stub.
   */
  readonly httpClient: HttpClient.HttpClient;
  readonly events: {
    /**
     * Closed publish-only seam for `RenderEvent` values. Core implementations
     * redact and schema-decode before forwarding to the internal event bus.
     * Default stub fails closed until an EventService is wired by the loader.
     */
    readonly publishRender: (
      event: RenderEvent,
    ) => import("effect").Effect.Effect<void, import("@lando/sdk/errors").EventError>;
  };
}

const publishRenderNotWired = () =>
  Effect.fail(
    new EventError({
      message: "publishRender is not wired for this plugin context.",
      event: "render",
      remediation:
        "Fix the handler or emitter for event `render`, then re-run the operation that publishes it.",
    }),
  );

/** Build a `LandoPluginContext` whose plugin host services are scoped to `id`. */
export const makeLandoPluginContext = (input: {
  readonly id: string;
  readonly stateStore: StateStoreShape;
  readonly pluginStateRoot: AbsolutePath;
  readonly httpClient: HttpClient.HttpClient;
  readonly publishRender?: LandoPluginContext["events"]["publishRender"];
}): LandoPluginContext => ({
  id: input.id,
  managedFiles: { pluginId: input.id },
  stateStore: makePluginStateStore(input.stateStore, input.pluginStateRoot),
  httpClient: input.httpClient,
  events: {
    publishRender: input.publishRender ?? publishRenderNotWired,
  },
});
