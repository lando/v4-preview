import { expect, test } from "bun:test";
import { Dataset, RemoteSource } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { type RemoteSyncOptions, appPull, appPush } from "../../src/operations/remote.ts";
import { makeExistingPlanHarness, supervisedStopDocument } from "./existing-plan-purpose-support.ts";

const document = supervisedStopDocument({ name: "consent", remotes: { dev: { source: "vendor" } } });

const sync = async (
  operation: typeof appPull | typeof appPush,
  options: RemoteSyncOptions,
  confirm?: Parameters<typeof appPull>[2],
) => {
  const h = await makeExistingPlanHarness({ document });
  const moved: string[] = [];
  const move = (what: string) => Effect.sync(() => void moved.push(what));
  const stream = { _tag: "stream" as const };
  const layer = Layer.mergeAll(
    h.layer,
    Layer.succeed(
      RemoteSource,
      RemoteSource.of({
        id: "vendor",
        configSchema: Schema.Unknown,
        capabilities: { environments: true, push: true, datasets: ["config"] },
        listEnvironments: () => Effect.succeed([{ id: "test" }]),
        resolve: (_config, env) => Effect.succeed({ remote: "dev", env, dataset: "config" }),
        fetch: () => Effect.as(move("fetch"), stream),
        send: () => move("send"),
      }),
    ),
    Layer.succeed(
      Dataset,
      Dataset.of({
        id: "test",
        kind: "config",
        capabilities: { capture: true, apply: true },
        artifactFormat: { endpoint: "stream" },
        capture: () => Effect.as(move("capture"), stream),
        apply: () => Effect.as(move("apply"), { changed: true }),
        localStore: () => Effect.as(move("locate store"), null),
      }),
    ),
  );
  try {
    const result = await Effect.runPromise(
      operation({ cwd: h.root, env: "test", ...options }, undefined, confirm).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    );
    return { result, moved };
  } finally {
    await h.cleanup();
  }
};

const directions = [
  { commandId: "app:pull", operation: appPull },
  { commandId: "app:push", operation: appPush },
] as const;

for (const { commandId, operation } of directions) {
  test.each([{ noInteractive: true }, {}])(
    `${commandId} without consent moves nothing: %j`,
    async (options) => {
      const { result, moved } = await sync(operation, options);

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "CommandConfirmationError", reason: "non-interactive", commandId, flag: "yes" },
      });
      expect(moved).toEqual([]);
    },
  );

  test(`${commandId} never asks when told not to`, async () => {
    const asked: string[] = [];
    const { result, moved } = await sync(operation, { noInteractive: true }, ({ message }) =>
      Effect.sync(() => void asked.push(message)),
    );

    expect(result).toMatchObject({ failure: { _tag: "CommandConfirmationError", commandId } });
    expect({ asked, moved }).toEqual({ asked: [], moved: [] });
  });

  test(`${commandId} proceeds with yes even when prompts are disabled`, async () => {
    const { result, moved } = await sync(operation, { yes: true, noInteractive: true });

    expect(result._tag).toBe("Success");
    expect(moved).toContain(commandId === "app:pull" ? "apply" : "send");
  });
}
