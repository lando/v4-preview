import { LANDO_HOST_EVENT_ENV } from "@lando/sdk/schema";
import { HostEnvironment } from "@lando/sdk/services";
import { Context, Effect } from "effect";
import { HostExecutionDefaults } from "../services/host-execution-context.ts";

// Only the veto crosses a delegation boundary. Never replace the receiving runtime's environment.
const NestedHostEvent = Context.Reference<boolean>("@lando/engine/NestedHostEvent", {
  defaultValue: () => false,
});

const marked = (context: Context.Context<never>) =>
  Context.get(context, NestedHostEvent) ||
  Context.get(context, HostEnvironment)?.[LANDO_HOST_EVENT_ENV] === "1" ||
  Context.get(context, HostExecutionDefaults)?.env[LANDO_HOST_EVENT_ENV] === "1";

export const preserveHostEventMarker = <Services>(
  host: Context.Context<never>,
  runtime: Context.Context<Services>,
) => (marked(host) || marked(runtime) ? Context.add(runtime, NestedHostEvent, true) : runtime);

// A nested Lando process cannot opt back into host events by supplying a clean environment.
export const skipHostEventsForInvocation = Effect.contextWith((context: Context.Context<never>) =>
  Effect.succeed(process.env[LANDO_HOST_EVENT_ENV] === "1" || marked(context)),
);
