import * as BunProcessRunner from "@lando/engine/services/process-runner";
import {
  InteractionService,
  type InteractionServiceShape,
  ProcessRunner,
  StateStore,
} from "@lando/sdk/services";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import { type AppConfigMigrateOptions, appConfigMigrate } from "../../src/cli/commands/app-config-migrate.ts";
import {
  type AppConfigTranslateOptions,
  appConfigTranslate,
} from "../../src/cli/commands/app-config-translate.ts";
import { type InitAppOptions, type InitAppResult, initApp } from "../../src/cli/commands/init.ts";
import { type RecipeTsConsent, recipeTsConsent } from "../../src/recipes/ts-consent.ts";

export const ownerOnlyFileAccess: PrivateFileAccess = PrivateFileAccessService.of({
  enforce: (path) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(PrivateFileAccessService, (access) => Effect.promise(() => access.enforce(path))).pipe(
          Effect.provide(PrivateFileAccessService.layer),
        ),
      ),
    ),
  verify: (path) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(PrivateFileAccessService, (access) => Effect.promise(() => access.verify(path))).pipe(
          Effect.provide(PrivateFileAccessService.layer),
        ),
      ),
    ),
});

/** Init options for tests; a local recipe.ts is refused unless the test passes a consent policy. */
type TestInitOptions<Omitted extends keyof InitAppOptions = never> = Omit<
  InitAppOptions,
  Omitted | "recipeTsConsent"
> & {
  readonly recipeTsConsent?: RecipeTsConsent;
  readonly interaction?: InteractionServiceShape;
};

const withTestConsent = <Options extends { readonly recipeTsConsent?: RecipeTsConsent }>(
  options: Options,
) => ({
  ...options,
  recipeTsConsent: options.recipeTsConsent ?? recipeTsConsent.refuse("caller-not-authorized"),
});

const withOptionalInteraction = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  interaction: InteractionServiceShape | undefined,
): Effect.Effect<A, E, R> =>
  interaction === undefined ? effect : effect.pipe(Effect.provideService(InteractionService, interaction));

export const initAppWithOwnerOnlyFileAccess = (
  options: TestInitOptions<"privateFileAccess">,
  runner = Effect.runSync(ProcessRunner.pipe(Effect.provide(BunProcessRunner.layer))),
): Promise<InitAppResult> => {
  const { interaction, ...initOptions } = options;
  return Effect.runPromise(
    withOptionalInteraction(
      initApp({ ...withTestConsent(initOptions), privateFileAccess: ownerOnlyFileAccess }),
      interaction,
    ).pipe(
      Effect.provideService(ProcessRunner, runner),
      Effect.provideService(StateStore, makeTestStateStore().service),
    ),
  );
};

export const initAppWithProcessRunner = (options: TestInitOptions): Promise<InitAppResult> => {
  const { interaction, ...initOptions } = options;
  return Effect.runPromise(
    withOptionalInteraction(initApp(withTestConsent(initOptions)), interaction).pipe(
      Effect.provide(BunProcessRunner.layer),
      Effect.provideService(StateStore, makeTestStateStore().service),
    ),
  );
};

export const appConfigMigrateWithOwnerOnlyFileAccess = (options: AppConfigMigrateOptions = {}) =>
  appConfigMigrate({ ...options, privateFileAccess: ownerOnlyFileAccess });

export const appConfigTranslateWithOwnerOnlyFileAccess = (options: AppConfigTranslateOptions = {}) =>
  appConfigTranslate({ ...options, privateFileAccess: ownerOnlyFileAccess });

export const privateFileAccessLayer = PrivateFileAccessService.layer;
