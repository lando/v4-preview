import { expect, test } from "bun:test";
import type { RebuildAppError, RestartAppError, StartAppError, StorageResetAppError } from "@lando/sdk/app";
import type {
  ProviderInternalError,
  ProviderUnavailableError,
  ServiceStorageResetError,
  VolumeOperationError,
} from "@lando/sdk/errors";
import type { Effect } from "effect";
import type { rebuildApp } from "../../src/operations/rebuild.ts";
import type { restartApp } from "../../src/operations/restart.ts";
import type { startApp } from "../../src/operations/start.ts";
import type { resetAppStorage } from "../../src/operations/storage-reset-app.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(value: T): T => value;

test("storage reset refusals belong to reset, not ordinary start, restart, or rebuild", () => {
  type StartErrors = StartAppError | Effect.Error<ReturnType<typeof startApp>>;
  type RebuildErrors = RebuildAppError | Effect.Error<ReturnType<typeof rebuildApp>>;
  type RestartErrors = RestartAppError | Effect.Error<ReturnType<typeof restartApp>>;
  type ResetErrors = Effect.Error<ReturnType<typeof resetAppStorage>>;
  expect(assertType<Equal<Extract<StartErrors, ServiceStorageResetError>, never>>(true)).toBe(true);
  expect(assertType<Equal<Extract<RebuildErrors, ServiceStorageResetError>, never>>(true)).toBe(true);
  expect(assertType<Equal<Extract<RestartErrors, ServiceStorageResetError>, never>>(true)).toBe(true);
  expect(
    assertType<Equal<Extract<StorageResetAppError, ServiceStorageResetError>, ServiceStorageResetError>>(
      true,
    ),
  ).toBe(true);
  expect(
    assertType<Equal<Extract<ResetErrors, ServiceStorageResetError>, ServiceStorageResetError>>(true),
  ).toBe(true);
});

test("the declared reset error union is exactly the operation's error channel", () => {
  type ResetErrors = Effect.Error<ReturnType<typeof resetAppStorage>>;
  type ProviderFailures = ProviderInternalError | ProviderUnavailableError | VolumeOperationError;
  expect(assertType<Equal<Exclude<ResetErrors, StorageResetAppError>, never>>(true)).toBe(true);
  expect(assertType<Equal<Exclude<StorageResetAppError, ResetErrors>, never>>(true)).toBe(true);
  expect(assertType<Equal<Extract<StorageResetAppError, ProviderFailures>, ProviderFailures>>(true)).toBe(
    true,
  );
});
