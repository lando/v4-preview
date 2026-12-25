import { Context, type Effect } from "effect";
import type { ProviderUnavailableError } from "../errors/index.ts";
import type { NetworkTrustPlan } from "../network-trust/index.ts";
import type { RegistryMirrors } from "../schema/registry-mirrors.ts";

/** Network settings from Lando's own config that a Lando-managed runtime pulls images with. */
export interface RuntimeNetworkSettingsShape {
  /** Absent when Lando config sets no proxy; the runtime then keeps the one it inherits. */
  readonly proxy?: NetworkTrustPlan["proxy"];
  /** Absent when Lando config adds no certificate authority. */
  readonly ca?: {
    readonly trustHost: boolean;
    /** Reads the configured PEM files, so an unreadable one stops only work that needs the runtime. */
    readonly certificates: Effect.Effect<ReadonlyArray<string>, ProviderUnavailableError>;
  };
  readonly registryMirrors?: RegistryMirrors;
}

/**
 * Supplied when the host builds a runtime provider, and undefined when Lando config sets none of
 * these. Proxy variables from the caller's shell never appear here.
 */
export const RuntimeNetworkSettings = Context.Reference<RuntimeNetworkSettingsShape | undefined>(
  "@lando/sdk/RuntimeNetworkSettings",
  { defaultValue: () => undefined },
);
