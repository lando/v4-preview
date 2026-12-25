import { expect, test } from "bun:test";
import { CommandStop } from "@lando/sdk/services";
import { Effect } from "effect";

const firstToFinish = Effect.gen(function* () {
  const stop = yield* CommandStop;
  return yield* Effect.raceFirst(
    stop.requested.pipe(Effect.as("stopped")),
    Effect.yieldNow.pipe(Effect.as("work")),
  );
});

test("a host that provides no command stop never requests one", async () => {
  expect(await Effect.runPromise(firstToFinish)).toBe("work");
});

test("a host's requested stop reaches the command", async () => {
  expect(
    await Effect.runPromise(
      firstToFinish.pipe(Effect.provideService(CommandStop, { requested: Effect.void })),
    ),
  ).toBe("stopped");
});
