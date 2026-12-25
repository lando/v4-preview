import {
  locateBuiltContainerHelperForTest,
  resolveBuiltContainerHelperForTest,
  supervisedExecFixtureOptions,
} from "@lando/container-runtime/testing/exec-supervision";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { makeTestStateStore, withTestVolumeLocks } from "@lando/engine/testing/state-store";
import { layer as providerLayer } from "@lando/provider-podman";
import { AbsolutePath } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { makeProcessTestDir } from "../../../../scripts/test-preload-teardown.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

export const makeProviderLayer = (options: NonNullable<Parameters<typeof providerLayer>[0]> = {}) =>
  Layer.effect(RuntimeProvider, Effect.map(RuntimeProvider, withTestVolumeLocks)).pipe(
    Layer.provide(
      providerLayer({
        locateContainerHelper: locateBuiltContainerHelperForTest,
        resolveContainerHelper: resolveBuiltContainerHelperForTest,
        ...(process.env.LANDO_USER_DATA_ROOT === undefined
          ? {}
          : { fileModeStagingRoot: process.env.LANDO_USER_DATA_ROOT }),
        ...options,
        ...supervisedExecFixtureOptions(options.podmanApi),
        appliedPlanState:
          options.appliedPlanState ??
          makePluginStateStore(
            makeTestStateStore().service,
            AbsolutePath.make(makeProcessTestDir("podman-contract-")),
            ownerOnlyFileAccess,
          ),
      }),
    ),
  );
