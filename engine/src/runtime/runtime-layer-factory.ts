import type { ConfigError, HostApprovalRequiredError, LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import type {
  ConfigService,
  PathsService,
  PluginRegistry,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, type Layer } from "effect";
import type { GlobalConfigSnapshot } from "../services/config.ts";
import type { LandoRuntimeOptions } from "./runtime-options.ts";

/** Why a runtime did not start. Project plugins that the user did not approve end it too. */
export type RuntimeLayerFailure = ConfigError | HostApprovalRequiredError | LandoRuntimeBootstrapError;

export type RuntimeLayer = Layer.Layer<never, RuntimeLayerFailure>;
export type ProviderRuntimeLayer = Layer.Layer<
  PathsService | RuntimeProviderRegistry | PluginRegistry | PrivateFileAccessService,
  RuntimeLayerFailure
>;

type ProviderRuntimeOptions = LandoRuntimeOptions & { readonly bootstrap: "provider" };

export class RuntimeLayerFactory extends Context.Service<
  RuntimeLayerFactory,
  {
    readonly makeProviderInventory?: (
      options: LandoRuntimeOptions,
      snapshot?: GlobalConfigSnapshot["Service"],
    ) => Layer.Layer<RuntimeProviderRegistry | PluginRegistry, unknown>;
    readonly make: {
      (options: ProviderRuntimeOptions, snapshot?: GlobalConfigSnapshot["Service"]): ProviderRuntimeLayer;
      (
        options: LandoRuntimeOptions & { readonly bootstrap: "minimal" },
      ): Layer.Layer<ConfigService | PathsService, RuntimeLayerFailure>;
      (
        options: LandoRuntimeOptions & { readonly bootstrap: "plugins" },
      ): Layer.Layer<ConfigService | PathsService, RuntimeLayerFailure>;
      (options: LandoRuntimeOptions): RuntimeLayer;
    };
  }
>()("@lando/engine/RuntimeLayerFactory") {}
