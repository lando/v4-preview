import { expect, test } from "bun:test";
import { Writable } from "node:stream";
import { writePromptToStream } from "../src/io.ts";

const listeners = (stream: Writable) => ({
  error: stream.listenerCount("error"),
  close: stream.listenerCount("close"),
});

test.each([
  { name: "default", options: {} },
  { name: "without auto-destroy", options: { autoDestroy: false, emitClose: false } },
])("a failed prompt write rejects and releases its listeners ($name)", async ({ options }) => {
  const stream = new Writable({
    ...options,
    write(_chunk, _encoding, callback) {
      callback(new Error("prompt sink failed"));
    },
  });
  const before = listeners(stream);

  await expect(writePromptToStream(stream, "Delete?")).rejects.toThrow("prompt sink failed");
  // The stream reports the same error as an event after the callback; it must not go unhandled.
  await new Promise((resolve) => setImmediate(resolve));

  expect(listeners(stream)).toEqual(before);
});

test("an acknowledged prompt write resolves and releases its listeners", async () => {
  const written: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      written.push(String(chunk));
      callback();
    },
  });
  const before = listeners(stream);

  await writePromptToStream(stream, "Delete?");

  expect(written).toEqual(["Delete?"]);
  expect(listeners(stream)).toEqual(before);
});
