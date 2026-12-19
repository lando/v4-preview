import { Context, type Effect, type Scope } from "effect";

export class RefreshPluginGraph extends Context.Service<
  RefreshPluginGraph,
  { readonly refresh: Effect.Effect<Context.Context<never>, unknown, Scope.Scope> }
>()("@lando/core/RefreshPluginGraph") {}
