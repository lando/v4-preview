import { AppLifecycleEventName } from "@lando/sdk/schema";
import { reservedToolingNameOwner } from "../commands/reserved-tokens.ts";
import type { EffectiveTooling } from "./effective-tooling.ts";

// Reserved for remote sync whether or not a remote connector is installed, so
// an authored hook keeps working once one is.
const REMOTE_HOOK_EVENT_NAMES = ["post-pull", "post-push", "post-switch", "post-code-sync"] as const;

/** App lifecycle and remote-hook events, which run during lifecycle operations rather than on request. */
export const RESERVED_EVENT_NAMES: ReadonlySet<string> = new Set([
  ...AppLifecycleEventName.literals,
  ...REMOTE_HOOK_EVENT_NAMES,
]);

/** Whether steps of `event` get `event.*`. The steps before and after a task don't. */
export const eventHasData = (event: string): boolean => RESERVED_EVENT_NAMES.has(event);

/** The reserved app or remote-hook events a tooling task's brackets would also bind. */
export const reservedEventCollisions = (taskName: string): ReadonlyArray<string> =>
  [`pre-${taskName}`, `post-${taskName}`].filter((event) => RESERVED_EVENT_NAMES.has(event));

export const validEventNames = (
  effectiveTooling: EffectiveTooling,
  internalToolingNames: readonly string[],
): ReadonlyArray<string> => {
  const internal = new Set(internalToolingNames);
  const brackets = Object.keys(effectiveTooling)
    .filter((name) => !internal.has(name) && reservedToolingNameOwner(name) === undefined)
    .flatMap((name) => [`pre-${name}`, `post-${name}`])
    .sort();
  return [...new Set([...RESERVED_EVENT_NAMES, ...brackets])];
};
