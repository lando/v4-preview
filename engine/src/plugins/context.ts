// Constrained context plugins receive instead of internal core objects. Exposes
// `managedFiles`, a `ManagedFileService` view pre-namespaced to the plugin id.
// Plugin writes always record `owner: <plugin-id>`; a plugin cannot see, remove,
// or adopt files owned by another plugin or by core. `stateStore` is likewise
// pre-rooted to `<userDataRoot>/plugin-state/<plugin-id>/` by the host; plugin code
// cannot select another durable-state root. `httpClient` is the host-owned
// Effect HttpClient for outbound HTTP; construction sites must supply the
// real runtime client with no silent fake fallback.

import { posix as pathPosix } from "node:path";
import { EventError, ManagedFileError } from "@lando/sdk/errors";
import type { RenderEvent } from "@lando/sdk/events";
import type {
  AbsolutePath,
  ManagedFile,
  ManagedFilePlan,
  ManagedFileResult,
  PortablePath,
} from "@lando/sdk/schema";
import type {
  ManagedFileApplyOptions,
  ManagedFileSelector,
  ManagedFileService,
  StateStoreShape,
} from "@lando/sdk/services";
import type { Context, Scope } from "effect";
import { Effect } from "effect";
import type * as HttpClient from "effect/http/HttpClient";

import { CORE_VERSION } from "../version.ts";
import { type PluginStateStore, makePluginStateStore } from "./context-state.ts";

type ManagedFileServiceImpl = Context.Service.Shape<typeof ManagedFileService>;

/** A `ManagedFile` a plugin declares; the `owner` and base are supplied by the surface. */
export type PluginManagedFile = Omit<ManagedFile, "owner" | "base"> & {
  readonly owner?: never;
  readonly base?: never;
};

/** A `remove` selector a plugin declares; `owner` and base are supplied by the surface. */
export type PluginManagedFileSelector = Omit<ManagedFileSelector, "owner" | "base"> & {
  readonly owner?: never;
  readonly base?: never;
};

/** The owner-scoped `ManagedFileService` view a plugin operates through. */
export interface PluginManagedFiles {
  readonly pluginId: string;
  readonly plan: (
    files: ReadonlyArray<PluginManagedFile>,
  ) => Effect.Effect<ManagedFilePlan, ManagedFileError>;
  readonly apply: (
    files: ReadonlyArray<PluginManagedFile>,
    opts?: ManagedFileApplyOptions,
  ) => Effect.Effect<ManagedFileResult, ManagedFileError, Scope.Scope>;
  readonly remove: (
    selector?: PluginManagedFileSelector,
  ) => Effect.Effect<ManagedFileResult, ManagedFileError>;
}

type PluginManagedFileOperation = "plan" | "apply" | "remove";

const ownerOf = (value: { readonly owner?: unknown }): unknown => value.owner;
const normalizeManagedPath = (path: PortablePath): string => pathPosix.normalize(path);

/**
 * Build a `ManagedFileService` view that forces `owner: ownerId` on every write
 * and refuses to touch another owner's files. Cross-owner conflicts on disk are
 * enforced inline by `ManagedFileService` via self-describing ownership markers.
 */
export const makePluginManagedFiles = (
  ownerId: string,
  service: ManagedFileServiceImpl,
): PluginManagedFiles => {
  const ownershipError = (
    operation: PluginManagedFileOperation,
    path: PortablePath | undefined,
    remediation: string,
  ): ManagedFileError => new ManagedFileError({ reason: "conflict", operation, path, remediation });

  const rejectDeclaredForeignOwner = (
    files: ReadonlyArray<PluginManagedFile>,
    operation: PluginManagedFileOperation,
  ): Effect.Effect<void, ManagedFileError> => {
    for (const file of files) {
      const declared = ownerOf(file);
      if (declared !== undefined && declared !== ownerId) {
        return Effect.fail(
          ownershipError(
            operation,
            file.path,
            `Plugin "${ownerId}" cannot manage files on behalf of owner "${String(declared)}".`,
          ),
        );
      }
      if ("base" in file && file.base !== undefined) {
        return Effect.fail(
          ownershipError(
            operation,
            file.path,
            `Plugin "${ownerId}" cannot declare a managed-file base; plugin files are rooted by the host app.`,
          ),
        );
      }
    }
    return Effect.void;
  };

  const withOwner = (file: PluginManagedFile): ManagedFile =>
    ({ ...file, path: normalizeManagedPath(file.path) as PortablePath, owner: ownerId }) as ManagedFile;

  const plan: PluginManagedFiles["plan"] = (files) =>
    rejectDeclaredForeignOwner(files, "plan").pipe(Effect.andThen(service.plan(files.map(withOwner))));

  const apply: PluginManagedFiles["apply"] = (files, opts) =>
    rejectDeclaredForeignOwner(files, "apply").pipe(
      Effect.andThen(service.apply(files.map(withOwner), opts)),
    );

  const remove: PluginManagedFiles["remove"] = (selector = {}) => {
    const declared = ownerOf(selector);
    if (declared !== undefined && declared !== ownerId) {
      return Effect.fail(
        ownershipError(
          "remove",
          selector.path,
          `Plugin "${ownerId}" cannot remove files owned by "${String(declared)}".`,
        ),
      );
    }
    if ("base" in selector && selector.base !== undefined) {
      return Effect.fail(
        ownershipError(
          "remove",
          selector.path,
          `Plugin "${ownerId}" cannot declare a managed-file base; plugin files are rooted by the host app.`,
        ),
      );
    }
    const normalizedPath =
      selector.path === undefined ? undefined : (normalizeManagedPath(selector.path) as PortablePath);
    const normalizedPaths = selector.paths?.map((path) => normalizeManagedPath(path) as PortablePath);
    const scoped: ManagedFileSelector = {
      ...(selector.id === undefined ? {} : { id: selector.id }),
      ...(selector.marker === undefined ? {} : { marker: selector.marker }),
      ...(normalizedPath === undefined ? {} : { path: normalizedPath }),
      ...(normalizedPaths === undefined ? {} : { paths: normalizedPaths }),
      owner: ownerId,
    };
    return service.remove(scoped);
  };

  return { pluginId: ownerId, plan, apply, remove };
};

/** Constrained context a plugin receives at runtime. */
export interface LandoPluginContext {
  readonly id: string;
  readonly managedFiles: PluginManagedFiles;
  readonly stateStore: PluginStateStore;
  /**
   * Host-owned Effect `HttpClient` for outbound HTTP. Supplied by the host
   * context builder from the real runtime client — never an inert stub.
   */
  readonly httpClient: HttpClient.HttpClient;
  readonly events: {
    /**
     * Closed publish-only seam for `RenderEvent` values. Core implementations
     * redact and schema-decode before forwarding to the internal event bus.
     * Default stub fails closed until an EventService is wired by the loader.
     */
    readonly publishRender: (
      event: RenderEvent,
    ) => import("effect").Effect.Effect<void, import("@lando/sdk/errors").EventError>;
  };
}

const publishRenderNotWired = () =>
  Effect.fail(
    new EventError({
      message: "publishRender is not wired for this plugin context.",
      event: "render",
      remediation:
        "Fix the handler or emitter for event `render`, then re-run the operation that publishes it.",
    }),
  );

/** Build a `LandoPluginContext` whose plugin host services are scoped to `id`. */
export const makeLandoPluginContext = (input: {
  readonly id: string;
  readonly managedFileService: ManagedFileServiceImpl;
  readonly stateStore: StateStoreShape;
  readonly pluginStateRoot: AbsolutePath;
  readonly privateFileAccess: import("@lando/state-store/private-file-access").PrivateFileAccess;
  readonly httpClient: HttpClient.HttpClient;
  readonly publishRender?: LandoPluginContext["events"]["publishRender"];
}): LandoPluginContext => ({
  id: input.id,
  managedFiles: makePluginManagedFiles(input.id, input.managedFileService),
  stateStore: makePluginStateStore(input.stateStore, input.pluginStateRoot, input.privateFileAccess, {
    writer: CORE_VERSION,
  }),
  httpClient: input.httpClient,
  events: {
    publishRender: input.publishRender ?? publishRenderNotWired,
  },
});
