import { join } from "node:path";
import { AbsolutePath } from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeTestStateStore } from "@lando/state-store/testing";

export const privateFileAccess = {
  verify: async () => undefined,
  enforce: async () => undefined,
};

export const browserTrustState = (root: string, store: StateStoreShape = makeTestStateStore().service) =>
  makePluginStateStore(store, AbsolutePath.make(join(root, "ca-state")), privateFileAccess);
