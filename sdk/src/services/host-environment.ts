import { Context } from "effect";

/**
 * Invocation-scoped host environment variables.
 *
 * Host entrypoints provide this service for each CLI/runtime invocation so
 * runtime providers and host helpers read the invocation's environment instead
 * of mutating or racing on global `process.env`.
 */
export const HostEnvironment = Context.Reference<Readonly<Record<string, string | undefined>> | undefined>(
  "@lando/sdk/HostEnvironment",
  {
    defaultValue: () => undefined,
  },
);

export type HostEnvironmentShape = typeof HostEnvironment.Service;
