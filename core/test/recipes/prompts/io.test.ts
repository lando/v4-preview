import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import { PromptCancelledError } from "../../../src/recipes/prompts/driver.ts";
import { runInteractivePrompt } from "../../../src/recipes/prompts/interactive.ts";
import { createLineReader, createStdioPromptIO } from "../../../src/recipes/prompts/io.ts";

const expectReleased = (stream: PassThrough): void => {
  expect(stream.listenerCount("data")).toBe(0);
  expect(stream.listenerCount("end")).toBe(0);
  expect(stream.listenerCount("error")).toBe(0);
  expect(stream.isPaused()).toBe(true);
};

describe("createLineReader", () => {
  test("returns sequential buffered-ahead lines, including a blank, before EOF", async () => {
    // Given
    const stream = new PassThrough();
    const reader = createLineReader(stream);
    stream.end("first\nsecond\n\n");

    // When
    const first = await reader.readLine();
    const second = await reader.readLine();
    const third = await reader.readLine();
    const eof = await reader.readLine();

    // Then
    expect(first).toBe("first");
    expect(second).toBe("second");
    expect(third).toBe("");
    expect(eof).toBeUndefined();
    expectReleased(stream);
  });

  test("strips CR from CRLF lines", async () => {
    // Given
    const stream = new PassThrough();
    const reader = createLineReader(stream);
    stream.end("windows\r\n");

    // When
    const line = await reader.readLine();

    // Then
    expect(line).toBe("windows");
  });

  test("returns the final unterminated tail at end", async () => {
    // Given
    const stream = new PassThrough();
    const reader = createLineReader(stream);
    stream.end("tail");

    // When
    const line = await reader.readLine();

    // Then
    expect(line).toBe("tail");
  });

  test("detaches listeners and pauses after a successful read", async () => {
    // Given
    const stream = new PassThrough();
    const reader = createLineReader(stream);

    // When
    const linePromise = reader.readLine();
    stream.write("answer\n");
    const line = await linePromise;

    // Then
    expect(line).toBe("answer");
    expectReleased(stream);
  });

  test("detaches listeners and pauses after cancellation", async () => {
    // Given
    const stream = new PassThrough();
    const reader = createLineReader(stream);
    const controller = new AbortController();
    const linePromise = reader.readLine(controller.signal);

    // When
    controller.abort();

    // Then
    const cause = await linePromise.catch((caught: unknown) => caught);
    expect(cause).toBeInstanceOf(PromptCancelledError);
    expectReleased(stream);
  });

  test("remains reusable after cancellation", async () => {
    // Given
    const stream = new PassThrough();
    const reader = createLineReader(stream);
    const controller = new AbortController();
    const cancelledRead = reader.readLine(controller.signal);
    controller.abort();
    const cancellation = await cancelledRead.catch((cause: unknown) => cause);
    expect(cancellation).toBeInstanceOf(PromptCancelledError);

    // When
    const resumedRead = reader.readLine();
    stream.write("recovered\n");

    // Then
    expect(await resumedRead).toBe("recovered");
    expectReleased(stream);
  });

  test("detaches listeners and pauses after a stream error", async () => {
    // Given
    const stream = new PassThrough();
    const reader = createLineReader(stream);
    const failure = new Error("read failed");

    // When
    const linePromise = reader.readLine();
    stream.emit("error", failure);

    // Then
    const cause = await linePromise.catch((caught: unknown) => caught);
    expect(cause).toBe(failure);
    expectReleased(stream);
  });
});

describe("createStdioPromptIO on a terminal", () => {
  /** stdin as a terminal reports it: a TTY that switches raw mode; stderr captures the transcript. */
  const terminal = (chunks: ReadonlyArray<string> = [], signal?: AbortSignal, stderrIsTTY = true) => {
    const rawModes: boolean[] = [];
    const writes: { text: string; raw: boolean }[] = [];
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(mode: boolean) {
        stdin.isRaw = mode;
        rawModes.push(mode);
        return stdin;
      },
    });
    const stderr = Object.assign(new PassThrough(), { isTTY: stderrIsTTY });
    stderr.on("data", (chunk: Buffer) => writes.push({ text: chunk.toString(), raw: stdin.isRaw }));
    for (const chunk of chunks) stdin.write(chunk);
    const io = createStdioPromptIO({
      stdin,
      stderr,
      lineReader: createLineReader(stdin),
      ...(signal === undefined ? {} : { signal }),
    });
    return { io, stdin, rawModes, writes };
  };
  const secretPrompt = { name: "token", type: "secret", message: "Fixture token" } as const;
  const secretRead = (io: ReturnType<typeof terminal>["io"]) =>
    io.readLine({ secret: true, writePrompt: () => io.write(secretPrompt.message) });

  test("writes the secret prompt while masked and the closing newline after restoring line mode", async () => {
    const { io, writes } = terminal(["answer\r"]);

    const answer = await runInteractivePrompt(secretPrompt, { io, cwd: "." });

    expect(answer).toBe("answer");
    expect(writes.map(({ raw }) => raw)).toEqual([true, false]);
    expect(writes.at(-1)?.text).toBe("\n");
  });

  test("masks a secret typed into a terminal while stderr goes to a file", async () => {
    const { io, rawModes, writes } = terminal(["answer\r"], undefined, false);

    const answer = await runInteractivePrompt(secretPrompt, { io, cwd: "." });

    expect(answer).toBe("answer");
    expect(rawModes).toEqual([true, false]);
    expect(writes[0]?.raw).toBe(true);
  });

  test("restores line mode when an in-flight secret read is aborted", async () => {
    const controller = new AbortController();
    const { io, stdin, writes } = terminal([], controller.signal);
    const reading = new Promise<void>((resolve) => stdin.once("resume", resolve));
    const answer = runInteractivePrompt(secretPrompt, { io, cwd: "." });
    await reading;

    controller.abort();

    await expect(answer).rejects.toBeInstanceOf(PromptCancelledError);
    expect(stdin.isRaw).toBe(false);
    expect(writes.map(({ raw }) => raw)).toEqual([true]);
  });

  test("masks input again before reprinting a required secret prompt after a blank answer", async () => {
    const { io, writes } = terminal(["\ranswer\r"]);

    const answer = await runInteractivePrompt(secretPrompt, { io, cwd: "." });

    expect(answer).toBe("answer");
    expect(writes.filter(({ text }) => text.includes(secretPrompt.message)).map(({ raw }) => raw)).toEqual([
      true,
      true,
    ]);
  });

  const ask = (io: ReturnType<typeof terminal>["io"], kinds: ReadonlyArray<"text" | "secret">) =>
    kinds.reduce<Promise<(string | undefined)[]>>(
      async (answers, kind) => [
        ...(await answers),
        await (kind === "secret" ? secretRead(io) : io.readLine()),
      ],
      Promise.resolve([]),
    );

  test("a secret answer typed ahead after a text answer reaches the masked question", async () => {
    // Given: both answers arrive in one chunk before either question reads.
    const { io, rawModes } = terminal(["bird\ns3cr3t\r"]);

    // When
    const answers = await ask(io, ["text", "secret"]);

    // Then: the secret was read with echo off, and the terminal is back in line mode.
    expect(answers).toEqual(["bird", "s3cr3t"]);
    expect(rawModes).toEqual([true, false]);
  });

  test("a pasted run of answers answers each question in turn", async () => {
    // Given
    const { io } = terminal(["bird\ns3cr3t\ryes\n2\n"]);

    // When
    const answers = await ask(io, ["text", "secret", "text", "text"]);

    // Then
    expect(answers).toEqual(["bird", "s3cr3t", "yes", "2"]);
  });

  test.each([
    ["\\r\\n in one chunk", ["s3cr3t\r\n", "yes\n"]],
    ["\\r\\n split across chunks", ["s3cr3t\r", "\n", "yes\n"]],
  ])("the \\n of an Enter sent as %s does not answer the next question", async (_label, chunks) => {
    // Given
    const { io } = terminal(chunks);

    // When
    const answers = await ask(io, ["secret", "text"]);

    // Then
    expect(answers).toEqual(["s3cr3t", "yes"]);
  });

  test("a blank answer typed after the secret is read is still an answer", async () => {
    // Given
    const { io, stdin } = terminal(["s3cr3t\r"]);
    const secret = await secretRead(io);

    // When: the next question's Enter arrives on its own.
    stdin.write("\n");
    const answer = await io.readLine();

    // Then
    expect({ secret, answer }).toEqual({ secret: "s3cr3t", answer: "" });
  });

  test("an answer typed with a raw Enter during the secret ends the next question's line", async () => {
    // Given: raw mode delivers Enter as a bare \r, for the secret and for the answer typed after it.
    const { io } = terminal(["s3cret\rnext-answer\r"]);

    // When
    const answers = await ask(io, ["secret", "text"]);

    // Then
    expect(answers).toEqual(["s3cret", "next-answer"]);
  });

  test("a pasted \\r\\n run on line questions gives one answer per line", async () => {
    // Given
    const { io } = terminal(["bird\r\nowl\r\n"]);

    // When
    const answers = await ask(io, ["text", "text"]);

    // Then
    expect(answers).toEqual(["bird", "owl"]);
  });

  test("backspace removes one whole character from a secret, astral characters included", async () => {
    // Given: an emoji and a non-BMP letter, each erased by one backspace.
    const { io } = terminal(["pa\u{1F600}\x7fss\u{10400}\bword\r"]);

    // When
    const secret = await secretRead(io);

    // Then
    expect(secret).toBe("password");
  });

  test("backspace edits a secret and Ctrl-C cancels it, restoring line mode", async () => {
    // Given
    const { io, rawModes } = terminal(["s3cx\x7fr3t\r", "abc\x03"]);

    // When
    const secret = await secretRead(io);
    const cancelled = await secretRead(io).then(
      () => undefined,
      (error: unknown) => error,
    );

    // Then
    expect(secret).toBe("s3cr3t");
    expect(cancelled).toBeInstanceOf(PromptCancelledError);
    expect(rawModes).toEqual([true, false, true, false]);
  });
});
