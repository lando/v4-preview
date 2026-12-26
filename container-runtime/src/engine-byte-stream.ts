import { Effect, Stream } from "effect";
import type { EngineHttpRequest } from "./engine-api.ts";

/** `untilHead` guards only the wait for the response head; after it the engine may stay quiet for any time. */
export const engineByteStream = <E>(
  input: EngineHttpRequest,
  open: (request: EngineHttpRequest) => AsyncGenerator<Uint8Array>,
  onError: (cause: unknown) => E,
  untilHead: (head: Effect.Effect<unknown, E>) => Effect.Effect<unknown, E>,
): Stream.Stream<Uint8Array, E> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const controller = new AbortController();
      const head = Promise.withResolvers<void>();
      const iterator = open({
        ...input,
        signal:
          input.signal === undefined ? controller.signal : AbortSignal.any([input.signal, controller.signal]),
        onResponseHead: (status) => {
          head.resolve();
          input.onResponseHead?.(status);
        },
      });
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => {
          // Async-generator return queues behind next; abort the read before Effect awaits return.
          controller.abort();
          return iterator.return(undefined);
        }),
      );
      const first = iterator.next();
      // The stream below, or the wait for the head, reports how the first read ends.
      first.catch(() => undefined);
      yield* untilHead(Effect.tryPromise({ try: () => Promise.race([first, head.promise]), catch: onError }));
      let pending: typeof first | undefined = first;
      return Stream.fromAsyncIterable(
        {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              const next = pending ?? iterator.next();
              pending = undefined;
              return next;
            },
          }),
        },
        onError,
      );
    }),
  );
