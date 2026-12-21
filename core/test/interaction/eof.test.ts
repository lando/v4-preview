import { expect, test } from "bun:test";
import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { InteractionRequiredError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { makeInteractionService } from "../../src/interaction/service.ts";

test("promptAll fails once with the unanswered prompt when stdin has already ended", async () => {
  const stdin = Readable.from([]);
  const ended = once(stdin, "end");
  stdin.resume();
  await ended;

  const message = "How many replicas?";
  let questions = 0;
  const stderr = new Writable({
    write(chunk, _encoding, callback) {
      // Bound retries at the output sink even if a tight retry loop starves the test timer.
      if (chunk.toString().startsWith(message)) expect(++questions).toBe(1);
      callback();
    },
  });
  const service = makeInteractionService({ stdin, stderr });

  const failure = await Effect.runPromise(
    service
      .promptAll([{ type: "number", name: "replicas", message }], { interactive: true })
      .pipe(Effect.flip, Effect.scoped),
  );

  expect(failure).toBeInstanceOf(InteractionRequiredError);
  expect(failure).toMatchObject({ promptName: "replicas" });
  expect(questions).toBe(1);
}, 1_000);
