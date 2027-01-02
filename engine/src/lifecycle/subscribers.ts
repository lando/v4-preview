import { RedactionService } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { EventError, PluginLoadError } from "@lando/sdk/errors";
import type { LandoEvent } from "@lando/sdk/events";
import { LandoEvent as LandoEventSchema } from "@lando/sdk/events";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import type { NotifyConfig, PluginManifest } from "@lando/sdk/schema";
import {
  ConfigService,
  EventService,
  Logger,
  ManagedFileService,
  PathsService,
  PluginRegistry,
  type RegisteredCommand,
  StateStore,
} from "@lando/sdk/services";
import { preparePluginStateRoot } from "@lando/state-store/plugin";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { type Context, Effect, Layer, Result, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { builtInCommandIds, bundledPluginModules } from "../composition.ts";
import { makeLandoPluginContext } from "../plugins/context.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { EventDispatchControl } from "../services/event-service.ts";
import { makePublishRender } from "./publish-render.ts";
import { resolveNotifyConfig } from "./subscriber-config.ts";
import type { IndexedSubscriber } from "./subscriber-index.ts";
import { makeSubscriberRegistrationClosure, staticSubscriberCommandIds } from "./subscriber-index.ts";
import {
  type RuntimeSubscriberFactory,
  type RuntimeSubscriberHandler,
  isRuntimeSubscriberFactory,
  loadExternalSubscriberFactory,
  makeCachedSubscriberHandler,
} from "./subscriber-loader.ts";

export const canonicalSubscriberCommandIds = (
  manifests: ReadonlyArray<PluginManifest>,
  commands: ReadonlyArray<RegisteredCommand> = [],
  builtIns: ReadonlyArray<string> = builtInCommandIds(),
): ReadonlyArray<string> => {
  const ids = new Set(staticSubscriberCommandIds(manifests, builtIns));
  for (const command of commands) ids.add(command.id);
  return [...ids];
};

export const loadSubscriberFactory = (
  subscriber: IndexedSubscriber,
  modules: ReadonlyArray<LandoPluginModule>,
): Effect.Effect<RuntimeSubscriberFactory, PluginLoadError> => {
  if (subscriber.entry.module.startsWith("file://")) {
    return loadExternalSubscriberFactory(subscriber);
  }
  const module = modules.find((candidate) => candidate.name === subscriber.pluginName);
  if (module === undefined) return loadExternalSubscriberFactory(subscriber);
  const loader = module.subscriberFactoryLoaders?.get(subscriber.entry.id);
  if (loader === undefined) {
    return Effect.fail(
      new PluginLoadError({
        pluginName: subscriber.pluginName,
        message: `Bundled subscriber factory ${subscriber.entry.id} is not registered.`,
        remediation: `Register subscriber factory ${subscriber.entry.id} on the ${subscriber.pluginName} bundled plugin descriptor.`,
      }),
    );
  }
  return Effect.tryPromise({
    try: loader,
    catch: (cause) =>
      new PluginLoadError({
        pluginName: subscriber.pluginName,
        message: `Bundled subscriber factory ${subscriber.entry.id} failed to load: ${String(cause)}`,
        remediation: `Repair plugin ${subscriber.pluginName} so subscriber factory ${subscriber.entry.id} loads.`,
      }),
  }).pipe(
    Effect.flatMap((factory) =>
      isRuntimeSubscriberFactory(factory)
        ? Effect.succeed(factory)
        : Effect.fail(
            new PluginLoadError({
              pluginName: subscriber.pluginName,
              message: `Bundled subscriber factory ${subscriber.entry.id} did not export a factory.`,
              remediation: `Export a subscriber factory for ${subscriber.entry.id} from plugin ${subscriber.pluginName}.`,
            }),
          ),
    ),
  );
};

const projectedConfig = (subscriber: IndexedSubscriber, notify: NotifyConfig | undefined): unknown => {
  switch (subscriber.entry.configKey) {
    case undefined:
      return undefined;
    case "notify":
      return notify;
  }
};

type DispatchEntry = {
  readonly event: LandoEvent;
  readonly subscriber: IndexedSubscriber;
  readonly getHandler: Effect.Effect<RuntimeSubscriberHandler, PluginLoadError>;
  readonly logger: Context.Service.Shape<typeof Logger>;
};

const subscriberEventError = (
  input: Pick<DispatchEntry, "event" | "subscriber">,
  cause: unknown,
): EventError =>
  new EventError({
    event: input.event._tag,
    message: `Subscriber ${input.subscriber.pluginName}/${input.subscriber.entry.id} failed to load.`,
    cause,
    remediation: "Fix the failing event handler or emitter, then re-run the operation that publishes it.",
  });

const blocksOnFailure = (event: LandoEvent, subscriber: IndexedSubscriber) =>
  event._tag.startsWith("pre-") || (event._tag.startsWith("post-") && subscriber.entry.abortOnError);

const dispatchEntry = (input: DispatchEntry): Effect.Effect<void, EventError> => {
  const run = input.getHandler.pipe(
    mapFailures((cause) => subscriberEventError(input, cause)),
    Effect.flatMap((handler) => handler(input.event)),
  );
  if (blocksOnFailure(input.event, input.subscriber)) return run;
  if (input.event._tag.startsWith("cli-")) {
    return run.pipe(
      Effect.catch((cause) =>
        input.logger
          .debug("CLI lifecycle subscriber failed.", { subscriber: input.subscriber.entry.id, cause })
          .pipe(Effect.catch(() => Effect.void)),
      ),
    );
  }
  return run.pipe(
    Effect.catch((cause) =>
      input.logger
        .warn("Lifecycle subscriber failed.", { subscriber: input.subscriber.entry.id, cause })
        .pipe(Effect.catch(() => Effect.void)),
    ),
  );
};

export const layer = (
  privateFileAccess: PrivateFileAccess,
  modules: ReadonlyArray<LandoPluginModule> = bundledPluginModules(),
  builtIns: ReadonlyArray<string> = builtInCommandIds(),
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const plugins = yield* PluginRegistry;
      const configService = yield* ConfigService;
      const events = yield* EventService;
      const dispatchControl = yield* EventDispatchControl;
      const logger = yield* Logger;
      const managedFiles = yield* ManagedFileService;
      const stateStore = yield* StateStore;
      const paths = yield* PathsService;
      const httpClient = yield* HttpClient.HttpClient;
      const redaction = yield* RedactionService;
      const manifests = yield* plugins.list;
      const hasNotifySubscriber = manifests.some((manifest) =>
        manifest.subscribers?.some((subscriber) => subscriber.configKey === "notify"),
      );
      const notify = hasNotifySubscriber ? yield* resolveNotifyConfig(yield* configService.load) : undefined;
      const closure = makeSubscriberRegistrationClosure(manifests);
      const index = yield* closure.close({ builtIns });
      const handlers = new Map<IndexedSubscriber, RuntimeSubscriberHandler>();
      for (const [pluginName, subscribers] of Map.groupBy(index.subscribers, (entry) => entry.pluginName)) {
        const root = yield* Effect.result(preparePluginStateRoot(paths, pluginName));
        if (Result.isFailure(root)) {
          const { failure } = root;
          const { message, remediation } = failure;
          const path = failure.path ?? paths.pluginStateDir(pluginName);
          // An unavailable observer must not disable a lifecycle guard on a matching event.
          for (const subscriber of subscribers) {
            handlers.set(subscriber, (event) =>
              blocksOnFailure(event, subscriber)
                ? Effect.fail(
                    new EventError({
                      event: event._tag,
                      message: `Subscriber ${pluginName}/${subscriber.entry.id} cannot use ${path}. ${message}`,
                      cause: failure,
                      remediation,
                    }),
                  )
                : Effect.void,
            );
          }
          yield* publishCommandWarnings(
            [
              {
                code: "LANDO_PLUGIN_SUBSCRIBERS_UNAVAILABLE",
                message: `Cannot load event subscribers from ${pluginName} at ${path}. ${message}`,
                remediation,
                context: { plugin: pluginName, path },
              },
            ],
            { events },
          );
          continue;
        }
        const context = makeLandoPluginContext({
          id: pluginName,
          managedFileService: managedFiles,
          stateStore,
          pluginStateRoot: root.success,
          privateFileAccess,
          httpClient,
          publishRender: makePublishRender(events, redaction),
        });
        for (const subscriber of subscribers) {
          const getHandler = yield* makeCachedSubscriberHandler(
            loadSubscriberFactory(subscriber, modules),
            context,
            projectedConfig(subscriber, notify),
          );
          handlers.set(subscriber, (event) => dispatchEntry({ event, subscriber, getHandler, logger }));
        }
      }
      yield* dispatchControl.install({
        hasSubscribers: (eventName) => index.forEvent(eventName).length > 0,
        dispatch: (event) => {
          const entries = index.forEvent(event._tag);
          if (!Schema.is(LandoEventSchema)(event)) {
            return Effect.fail(
              new EventError({
                event: event._tag,
                message: "Indexed event failed schema validation.",
                remediation:
                  "Fix the failing event handler or emitter, then re-run the operation that publishes it.",
              }),
            );
          }
          return Effect.forEach(
            entries,
            (subscriber) => {
              const handler = handlers.get(subscriber);
              return handler === undefined
                ? Effect.fail(
                    subscriberEventError({ event, subscriber }, "Subscriber dispatch handler missing."),
                  )
                : handler(event);
            },
            { discard: true },
          );
        },
      });
    }),
  );

export const layerWithPrivateFileAccess = (
  modules: ReadonlyArray<LandoPluginModule> = bundledPluginModules(),
  builtIns: ReadonlyArray<string> = builtInCommandIds(),
) =>
  Layer.unwrap(
    Effect.map(PrivateFileAccessService, (privateFileAccess) => layer(privateFileAccess, modules, builtIns)),
  );
