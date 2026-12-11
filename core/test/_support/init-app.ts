import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { ProcessRunner, StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import { type InitAppOptions, type InitAppResult, initApp } from "../../src/cli/commands/init.ts";
import { type RecipeTsConsent, recipeTsConsent } from "../../src/recipes/ts-consent.ts";

/** Init options for tests; a local recipe.ts is refused unless the test passes a consent policy. */
type TestInitOptions = Omit<InitAppOptions, "recipeTsConsent"> & {
  readonly recipeTsConsent?: RecipeTsConsent;
};

const withTestConsent = <Options extends { readonly recipeTsConsent?: RecipeTsConsent }>(
  options: Options,
) => ({
  ...options,
  recipeTsConsent: options.recipeTsConsent ?? recipeTsConsent.refuse("caller-not-authorized"),
});

export const initAppForTest = (
  options: TestInitOptions,
  runner = Effect.runSync(ProcessRunner.pipe(Effect.provide(BunProcessRunner.layer))),
): Promise<InitAppResult> =>
  Effect.runPromise(
    initApp(withTestConsent(options)).pipe(
      Effect.provideService(ProcessRunner, runner),
      Effect.provideService(StateStore, makeTestStateStore().service),
    ),
  );
