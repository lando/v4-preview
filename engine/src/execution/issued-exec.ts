import type { ResolvedAppTarget } from "@lando/landofile/app-resolution";
import type { App } from "@lando/sdk/app";
import type { AppliedAppPlan, ServicePlan } from "@lando/sdk/schema";
import type { ExecTarget, RuntimeProviderShape } from "@lando/sdk/services";
import type { Scope } from "effect";
import type { ServiceIntent } from "./admission.ts";

/** Captured by the private retained open, never accepted from an invocation. */
export interface IssuedExec {
  readonly handle: App;
  readonly target: ResolvedAppTarget;
  readonly runtime: Scope.Scope;
  readonly scope: Scope.Scope;
  readonly provider: RuntimeProviderShape;
  readonly applied: AppliedAppPlan;
  readonly service: ServicePlan;
  readonly user: string;
}

const fixedCommand = (command: readonly string[]) => command.length === 1 && command[0] === "fixture";

/** One linear call through the fixed inert receiver. No general environment binding. */
export const issuedExecCall = ({
  handle,
  target,
  runtime,
  scope,
  provider,
  applied,
  service,
  user,
}: IssuedExec) => {
  const { root, app } = target;
  const { id, provider: providerId, engineIdentity } = applied;
  const fingerprint = engineIdentity?.fingerprint;
  const dispatch = provider.execStream;
  const open = () => runtime.state._tag !== "Closed" && scope.state._tag !== "Closed";
  const intact = () =>
    target.app === app &&
    app.kind === "user" &&
    app.id === id &&
    target.root === root &&
    app.root === root &&
    target.phase === "applied" &&
    target.plan === applied &&
    applied.id === id &&
    applied.root === root &&
    applied.provider === providerId &&
    applied.services[service.name] === service &&
    service.name === "web" &&
    user === "fixture" &&
    provider.id === providerId &&
    provider.execStream === dispatch &&
    provider.readEngineIdentity === undefined &&
    fingerprint !== undefined &&
    applied.engineIdentity?.fingerprint === fingerprint &&
    provider.engineIdentity?.fingerprint === fingerprint;
  let claimed = false;
  const claim = () => {
    if (claimed) return;
    claimed = true;
    let next: "handle" | "app" | "provider" | "placement" | "prepare" | "subscribe" | undefined = "handle";
    let derived: ExecTarget | undefined;
    return (intent: ServiceIntent) => {
      const expected = next;
      next = undefined;
      if (!intact() || expected !== (intent.kind === "dispatch" ? intent.phase : intent.kind)) return;
      switch (intent.kind) {
        case "tooling":
          return;
        case "handle":
          if (intent.handle !== handle || intent.target !== target) return;
          next = "app";
          break;
        case "app":
          if (
            intent.target !== target ||
            intent.options.service !== service.name ||
            intent.options.user !== user ||
            !fixedCommand(intent.options.command)
          )
            return;
          next = "provider";
          break;
        case "provider":
        case "placement":
          if (intent.target !== target || intent.service !== service || intent.provider !== provider) return;
          if (intent.kind === "placement" && intent.applied !== applied) return;
          next = intent.kind === "provider" ? "placement" : "prepare";
          break;
        case "dispatch":
          if (
            intent.target.plan !== applied ||
            intent.service !== service ||
            intent.provider !== provider ||
            intent.target.user !== user ||
            intent.target.expectedContainerId !== undefined ||
            !fixedCommand(intent.command)
          )
            return;
          if (intent.phase === "prepare") {
            derived = intent.target;
            next = "subscribe";
          } else if (intent.target !== derived) return;
          break;
      }
      return "borrowed" as const;
    };
  };
  return { open, claim };
};
