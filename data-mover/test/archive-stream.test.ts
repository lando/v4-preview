import { expect, test } from "bun:test";
import { Effect, Stream } from "effect";
import { encodeArchiveStream } from "../src/archive-stream.ts";

const encode = (body: Uint8Array, sizeBytes: number, format: "tar" | "tar.gz" = "tar") =>
  Effect.runPromise(
    encodeArchiveStream({
      body: Stream.make(body.subarray(0, 2), body.subarray(2)),
      sizeBytes,
      format,
      path: "/archive",
    }).pipe(Stream.runCollect, Effect.result),
  );

test("encodeArchiveStream rejects a body shorter than its declared size (#3064)", async () => {
  const result = await encode(new TextEncoder().encode("abc"), 5);
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") expect(result.failure.message).toContain("shorter than its declared 5");
});

test("encodeArchiveStream rejects a body longer than its declared size (#3064)", async () => {
  const result = await encode(new TextEncoder().encode("abcdef"), 5);
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") expect(result.failure.message).toContain("longer than its declared 5");
});

test("encodeArchiveStream accepts a body matching its declared size", async () => {
  const result = await encode(new TextEncoder().encode("abcde"), 5);
  expect(result._tag).toBe("Success");
});

test("encodeArchiveStream rejects size mismatches through compression too (#3064)", async () => {
  const short = await encode(new TextEncoder().encode("abc"), 5, "tar.gz");
  expect(short._tag).toBe("Failure");
  const long = await encode(new TextEncoder().encode("abcdef"), 5, "tar.gz");
  expect(long._tag).toBe("Failure");
  const exact = await encode(new TextEncoder().encode("abcde"), 5, "tar.gz");
  expect(exact._tag).toBe("Success");
});
