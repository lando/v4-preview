import {
  locateBuiltContainerHelperForTest,
  resolveBuiltContainerHelperForTest,
  supervisedExecFixtureOptions,
} from "@lando/container-runtime/testing/exec-supervision";
import { makeProviderLayer as providerLayer } from "../provider-fixture.ts";

export const makeProviderLayer = (
  options: Parameters<typeof providerLayer>[0],
  fixture?: Parameters<typeof providerLayer>[1],
) =>
  providerLayer(
    {
      locateContainerHelper: locateBuiltContainerHelperForTest,
      resolveContainerHelper: resolveBuiltContainerHelperForTest,
      ...options,
      ...supervisedExecFixtureOptions(options.podmanApi),
    },
    fixture,
  );
