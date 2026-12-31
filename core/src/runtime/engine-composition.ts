import { resolve } from "node:path";
import {
  locateContainerHelper,
  resolveContainerHelper,
} from "@lando/container-runtime/container-helper/assets";
import { resolveUserCacheRoot, resolveUserIncludesDir } from "@lando/engine/cache/paths";
import { type EngineCompositionInputs, installEngineCompositionIfAbsent } from "@lando/engine/composition";
import { makeSourceGitHttp } from "@lando/engine/runtime/source-git-http";
import { BuildSourceStore } from "@lando/engine/services/build-source-store";
import { httpJsonFetch } from "@lando/engine/services/json-fetch";
import { service as processRunner } from "@lando/engine/services/process-runner";
import { makeGitTransport } from "@lando/git/transport";
import { defaultSystemCaPems } from "@lando/http-client/network-trust";
import { StateStore } from "@lando/sdk/services";
import { makeSourceStore } from "@lando/source-acquisition";
import { Context, Effect, Layer } from "effect";
import { BUILT_IN_COMMAND_FACTS } from "../cli/built-in-command-facts";
import { BUILT_IN_EVENT_COMMANDS } from "../cli/built-in-event-commands";
import { makeArchiveTransport } from "../recipes/archive-transport";
import { defaultNpmRegistryClient } from "../recipes/npm-registry-client";
import { npmRegistryConfigSnapshot } from "../recipes/npm-registry-config";
import { retainedSourceTransports } from "../recipes/runtime-sources";

export const buildSourceStoreLayer = Layer.effect(
  BuildSourceStore,
  Effect.gen(function* () {
    const stateStore = yield* StateStore;
    const session = Effect.gen(function* () {
      const { transports } = yield* retainedSourceTransports();
      return yield* makeSourceStore({ stateStore, transports }).session;
    });
    const retained = yield* Effect.context<never>();
    return BuildSourceStore.of({
      session: session.pipe(Effect.updateContext((invocation) => Context.merge(retained, invocation))),
    });
  }),
);

export const baseEngineCompositionInputs: EngineCompositionInputs = {
  bundledPluginModules: [],
  builtInCommands: BUILT_IN_COMMAND_FACTS,
  builtInEventCommands: BUILT_IN_EVENT_COMMANDS,
  recordedCommandInputs: async (request) =>
    (await import("../cli/recorded-command-inputs")).recordedCommandInputs(request),
  landofileSourcePorts: (client, downloader, runtime) => {
    const archive = makeArchiveTransport(downloader, runtime?.requestContext);
    const npmClient = defaultNpmRegistryClient({
      fetchJson: (url, options) => httpJsonFetch(url, options, client, runtime?.requestContext),
      snapshot: npmRegistryConfigSnapshot(runtime?.registerSecrets, runtime?.readPolicy),
      archive,
    });
    const gitOptions = {
      systemCaPems: defaultSystemCaPems,
      http: makeSourceGitHttp(client, runtime?.requestContext),
      ...(runtime?.resolveNetworkTrust === undefined ? {} : { trust: runtime.resolveNetworkTrust }),
    };
    return {
      sources: {
        git: makeGitTransport(runtime?.processRunner ?? processRunner, gitOptions),
        npmRegistry: npmClient,
        archive,
      },
    };
  },
  landofileRuntimeInputs: {
    ports: {
      resolveUserCacheRoot,
      resolveUserIncludesDir,
      sources: {
        git: makeGitTransport(processRunner, {
          systemCaPems: defaultSystemCaPems,
          http: makeSourceGitHttp(),
        }),
        npmRegistry: defaultNpmRegistryClient(),
        archive: makeArchiveTransport(),
      },
    },
    templates: { modules: [] },
  },
  hostProxyWorkerEntry: () => ({
    execPath: process.execPath,
    entryPath: process.argv[1],
    bunSourceEntryPath: resolve(import.meta.dir, "../../bin/lando.ts"),
  }),
  locateContainerHelper,
  resolveContainerHelper,
};

installEngineCompositionIfAbsent(baseEngineCompositionInputs);
