import type { App } from "@lando/sdk/app";
import type { Scope } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import type { AppLifecycle } from "./lifecycle.ts";

export type IssuedApps = WeakMap<
  App,
  {
    readonly target: ResolvedAppTarget;
    readonly snapshot: ResolvedAppTarget;
    readonly lifecycle: AppLifecycle;
    readonly handleScope: Scope.Closeable;
  }
>;
