import { EventService } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import { withDetachedWorkerLock } from "../../../../src/subsystems/detached-worker/claim.ts";

const [path, userDataRoot] = process.argv.slice(2);
if (path === undefined || userDataRoot === undefined || process.send === undefined)
  throw new TypeError("Expected worker path, data root, and IPC channel");
const send = process.send.bind(process);
// The lock reports contention through its wait notice; tell the holder once it is seen.
const events = EventService.of({
  publish: (event) =>
    Effect.sync(() => {
      if (event._tag === "lock.wait") send("held");
    }),
  subscribe: () => Stream.empty,
  subscribeQueue: Effect.die("No event subscription in the lock contender."),
  waitFor: () => Effect.never,
  subscribeWithHistory: () => Effect.never,
  waitForAny: () => Effect.never,
  query: () => Effect.succeed([]),
});
await Effect.runPromise(
  withDetachedWorkerLock(
    {
      path,
      paths: { userDataRoot },
      label: "host-proxy-worker",
    },
    () =>
      Effect.sync(() => {
        process.stdout.write("entered\n");
      }),
  ).pipe(Effect.provideService(EventService, events)),
);
process.disconnect?.();
