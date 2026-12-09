import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import { loadUserLandofile } from "@lando/engine/landofile/app-resolution";
import { HostExecutionDefaults } from "@lando/engine/services/host-execution-context";
import * as EngineLandofileService from "@lando/engine/services/landofile-live";
import { CORE_VERSION } from "@lando/engine/version";
import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import { makeManagedFileTransactionGuard } from "@lando/managed-file/transaction-guard";
import { makeLandoPaths } from "@lando/paths";
import {
  HostEnvironment,
  LandofileService,
  ManagedFileTransactionGuard,
  PathsService,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as StateStoreLayer from "@lando/state-store/service";
import { Effect, Layer, Result } from "effect";
import { CliInvocation } from "../runtime/invocation-context";

/** Why the composed policy could not be read, as plain data a refusal can carry. */
export interface ComposedPolicyLoadFailure {
  readonly _tag: string;
  readonly message: string;
  readonly remediation?: string;
}

const loadFailure = (error: {
  readonly _tag: string;
  readonly message: string;
  readonly remediation?: string | undefined;
}): ComposedPolicyLoadFailure => ({
  _tag: error._tag,
  message: error.message,
  ...(error.remediation === undefined ? {} : { remediation: error.remediation }),
});

/**
 * The app's fully composed `commandAliases`, read without side effects: no bootstrap or lifecycle
 * events, no plugin discovery or materialization, no state or lockfile writes, no include acquisition,
 * no planning. Only the Landofile service runs, over a disk state store and transaction guard used for
 * reads alone, so it sees what is already on disk and in the source cache. Loaded lazily, off the
 * fresh-index path.
 */
export const readComposedAliasPolicy = Effect.fnUntraced(function* (
  appRoot: string,
): Effect.fn.Return<Result.Result<CommandAliasPolicy | undefined, ComposedPolicyLoadFailure>> {
  const invocation = yield* CliInvocation;
  // Template engines come from bundled plugin modules; importing them registers nothing.
  yield* Effect.promise(() => import("../runtime/bundled-plugins"));
  const paths = invocation.coldConfig?.paths() ?? makeLandoPaths({ env: invocation.env });
  const guard = Layer.effect(
    ManagedFileTransactionGuard,
    Effect.map(PrivateFileAccessService, (privateFileAccess) =>
      makeManagedFileTransactionGuard({ journalRoot: () => paths.roots.userDataRoot, privateFileAccess }),
    ),
  ).pipe(Layer.provide(PrivateFileAccessService.layer));
  const landofileService = EngineLandofileService.layerDefault.pipe(
    Layer.provide(Layer.merge(StateStoreLayer.layerAt(paths.roots, { writer: CORE_VERSION }), guard)),
  );
  const load = Effect.flatMap(LandofileService, (service) =>
    loadUserLandofile(service, { env: invocation.env }),
  );
  return yield* withDiscoveryCwd(appRoot, EngineLandofileService.withReadOnlyLandofile(load)).pipe(
    Effect.map((landofile) => landofile.document.commandAliases),
    Effect.provide(landofileService),
    Effect.provideService(PathsService, paths),
    Effect.provideService(CliInvocation, invocation),
    Effect.provideService(HostEnvironment, invocation.env),
    Effect.provideService(HostExecutionDefaults, {
      cwd: invocation.cwd,
      env: invocation.env,
      platform: process.platform,
    }),
    Effect.result,
    Effect.map(Result.mapError(loadFailure)),
  );
});
