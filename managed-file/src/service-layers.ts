import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { EventService, ManagedFileService } from "@lando/sdk/services";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Option } from "effect";
import { makeDiskBackend } from "./disk-backend.ts";
import { makeManagedFileEvents } from "./service-events.ts";
import { makeManagedFileService, makeManagedFileServiceFactory } from "./service-impl.ts";
import { ManagedFileServiceFactory } from "./service-types.ts";

const makeRuntimeDeps = Effect.fnUntraced(function* (privateFileAccess: PrivateFileAccess) {
  const eventService = yield* Effect.serviceOption(EventService);
  const redaction = yield* Effect.serviceOption(RedactionService);
  const redactor = Option.isSome(redaction)
    ? yield* redaction.value.forProfile("secrets")
    : createStandaloneRedactor("secrets");
  const events = makeManagedFileEvents(eventService, (text) => redactor.redactString(text));
  const backend = yield* makeDiskBackend({ defaultBase: () => process.cwd(), privateFileAccess });
  return { backend, events };
});

export const layerWithPrivateFileAccess: Layer.Layer<ManagedFileService, never, PrivateFileAccessService> =
  Layer.effect(
    ManagedFileService,
    PrivateFileAccessService.pipe(
      Effect.flatMap(makeRuntimeDeps),
      Effect.flatMap(({ backend, events }) => makeManagedFileService(backend, events)),
    ),
  );

export const layer: Layer.Layer<ManagedFileService> = layerWithPrivateFileAccess.pipe(
  Layer.provide(PrivateFileAccessService.layer),
);

export const layerFactoryWithPrivateFileAccess: Layer.Layer<
  ManagedFileServiceFactory,
  never,
  PrivateFileAccessService
> = Layer.effect(
  ManagedFileServiceFactory,
  PrivateFileAccessService.pipe(
    Effect.flatMap(makeRuntimeDeps),
    Effect.flatMap(({ backend, events }) => makeManagedFileServiceFactory(backend, events)),
  ),
);

export const layerFactory: Layer.Layer<ManagedFileServiceFactory> = layerFactoryWithPrivateFileAccess.pipe(
  Layer.provide(PrivateFileAccessService.layer),
);

export const layerServicesWithPrivateFileAccess: Layer.Layer<
  ManagedFileService | ManagedFileServiceFactory,
  never,
  PrivateFileAccessService
> = Layer.merge(layerWithPrivateFileAccess, layerFactoryWithPrivateFileAccess);
