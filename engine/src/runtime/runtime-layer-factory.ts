import type { ConfigError, LandoRuntimeBootstrapError } from "@lando/sdk/errors";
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

export type RuntimeLayer = Layer.Layer<never, ConfigError | LandoRuntimeBootstrapError>;
export type ProviderRuntimeLayer = Layer.Layer<
  PathsService | RuntimeProviderRegistry | PluginRegistry | PrivateFileAccessService,
  ConfigError | LandoRuntimeBootstrapError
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
      ): Layer.Layer<ConfigService | PathsService, ConfigError | LandoRuntimeBootstrapError>;
      (
        options: LandoRuntimeOptions & { readonly bootstrap: "plugins" },
      ): Layer.Layer<ConfigService | PathsService, ConfigError | LandoRuntimeBootstrapError>;
      (options: LandoRuntimeOptions): RuntimeLayer;
    };
  }
>()("@lando/engine/RuntimeLayerFactory") {}
