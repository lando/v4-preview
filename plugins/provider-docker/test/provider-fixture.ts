import { fixtureHelperOptionsFor } from "@lando/container-runtime/testing/exec-supervision";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeRuntimeProvider as factory } from "@lando/provider-docker";
import { AbsolutePath } from "@lando/sdk/schema";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";

const state = () =>
  makePluginStateStore(
    makeTestStateStore().service,
    AbsolutePath.make(makeProcessTestDir("docker-fixture-")),
    ownerOnlyFileAccess,
  );
export const makeRuntimeProvider = (options: NonNullable<Parameters<typeof factory>[0]> = {}) =>
  factory({
    ...fixtureHelperOptionsFor(options.dockerApi),
    ...options,
    // Isolate from the host Docker CLI context unless a test supplies env.
    env: options.env ?? {},
    appliedPlanState: options.appliedPlanState ?? state(),
  });
