import { makeDataRootResources } from "@lando/container-runtime/data-root-resources";
import type { EngineHttpApi, ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { listContainerArtifacts } from "@lando/container-runtime/image-list";
import { Effect } from "effect";
import { BUILT_ARTIFACT_STORE_LABEL } from "../services/build-artifact-name.ts";
import { retirementFailures } from "./temp-root-failure.ts";

type ResourceScope = {
  readonly api: EngineHttpApi;
  readonly context: ProviderErrorContext;
  readonly dataRoot: string;
  readonly store: string;
};

export const rootResourceLists = ({ api, context, dataRoot, store }: ResourceScope) => {
  const port = makeDataRootResources(api, context);
  const listed = (kind: "container" | "network" | "volume") =>
    port
      .list([kind], { dataRoot })
      .pipe(Effect.map((resources) => resources.filter((row) => row.dataRoot === dataRoot)));
  return {
    container: listed("container").pipe(
      Effect.map((rows) => rows.map((row) => ({ id: row.id, names: [row.name] }))),
    ),
    network: listed("network").pipe(
      Effect.map((rows) => rows.map((row) => ({ id: row.id, name: row.name }))),
    ),
    volume: listed("volume").pipe(Effect.map((rows) => rows.map((row) => ({ id: row.id })))),
    image: listContainerArtifacts(api, { labels: { [BUILT_ARTIFACT_STORE_LABEL]: store } }, context, {
      all: true,
    }),
  };
};

export const verifyRootResourcesAbsent = Effect.fnUntraced(function* (scope: ResourceScope) {
  const checks: ReadonlyArray<readonly [string, Effect.Effect<readonly { readonly id: string }[], unknown>]> =
    Object.entries(rootResourceLists(scope));
  const reports = yield* Effect.forEach(
    checks,
    ([kind, check]) =>
      check.pipe(
        Effect.timeout("30 seconds"),
        retirementFailures(`${kind} verification`),
        Effect.map((remaining) => ({
          retained: remaining.map(({ id: target }) => ({
            target,
            reason: `Owned ${kind} remains after retirement.`,
          })),
          failed: [],
        })),
        Effect.catch((error) => Effect.succeed({ retained: [], failed: [error] })),
      ),
    { concurrency: "unbounded" },
  );
  return {
    retained: reports.flatMap(({ retained }) => retained),
    failed: reports.flatMap(({ failed }) => failed),
  };
});
