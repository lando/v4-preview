import type { GlobalConfig } from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { Effect, Layer } from "effect";

export const configServiceLayer = (config: GlobalConfig): Layer.Layer<ConfigService> => {
  const load = Effect.succeed(config);
  return Layer.succeed(
    ConfigService,
    ConfigService.of({
      load,
      get: <K extends keyof GlobalConfig>(key: K) =>
        Effect.map(load, (loaded): GlobalConfig[K] => loaded[key]),
    }),
  );
};

export const emptyConfigServiceLayer: Layer.Layer<ConfigService> = configServiceLayer({} as GlobalConfig);
