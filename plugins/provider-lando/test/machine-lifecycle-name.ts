import { randomUUID } from "node:crypto";

export type LifecycleMachineKind = "managed" | "system";

/** Podman refuses a machine name longer than 30 characters. */
export const makeLifecycleMachineName = (kind: LifecycleMachineKind): string =>
  `lando-lifecycle-${kind}-${randomUUID().slice(0, 6)}`;
