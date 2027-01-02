import { expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { makeWorkflowCommands } from "../src/protocol/workflow-commands.ts";
import { fixtureRedaction } from "./protocol-fixture.ts";

type Stream = "stdout" | "stderr";
const encode = (text: string) => new TextEncoder().encode(text);

const fixture = () => {
  const events: Array<{ stream: Stream; kind: string; text: string }> = [];
  const commands = makeWorkflowCommands({
    ...fixtureRedaction(),
    observe: (event) =>
      Effect.sync(() => {
        events.push(event);
      }),
  });
  const write = (stream: Stream, text: string) => Effect.runSync(commands.write(stream, encode(text)));
  return { ...commands, events, writeText: write };
};

test("frames split UTF-8 and commands separately on stdout and stderr", () => {
  const protocol = fixture();
  const line = encode("café\r\n");
  Effect.runSync(protocol.write("stdout", line.subarray(0, 4)));
  protocol.writeText("stderr", "::war");
  protocol.writeText("stderr", "ning title=ignored::stderr message\r\n");
  Effect.runSync(protocol.write("stdout", line.subarray(4)));
  protocol.writeText("stdout", "::notice::stdout message\n");
  Effect.runSync(protocol.end("stderr"));
  Effect.runSync(protocol.end("stdout"));

  expect(protocol.events).toEqual([
    { stream: "stderr", kind: "warning", text: "stderr message" },
    { stream: "stdout", kind: "line", text: "café" },
    { stream: "stdout", kind: "notice", text: "stdout message" },
  ]);
});

test("only an exact resume token restores command parsing across streams", () => {
  const protocol = fixture();
  const token = "6d1c8e03f5a74b298f0e3d26a4c78159";
  const forgedResume = `::${token.slice(0, -1)}::`;
  protocol.writeText("stdout", `::stop-commands::${token}\n`);
  protocol.writeText("stderr", `##[warning]stopped\n::error::ordinary while stopped\n${forgedResume}\n`);
  protocol.writeText("stdout", "::warning::still stopped\n");
  protocol.writeText("stderr", `::${token}::\n::debug::resumed\n`);

  expect(protocol.events).toEqual([{ stream: "stderr", kind: "debug", text: "resumed" }]);
});

test.each(["set-env", "add-path"])("refuses the retired %s command without observing it", (command) => {
  const protocol = fixture();
  const exit = Effect.runSyncExit(protocol.write("stderr", encode(`::${command} name=KEY::unused\n`)));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(protocol.events).toEqual([]);
});

test("refuses a command that exceeds the line limit across writes", () => {
  const protocol = fixture();
  protocol.writeText("stdout", `::notice::${"x".repeat(32 * 1024)}`);
  const exit = Effect.runSyncExit(protocol.write("stdout", encode("y".repeat(32 * 1024))));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(protocol.events).toEqual([]);
});

test("refuses unfinished commands and repeated EOF without observing a control line", () => {
  const protocol = fixture();
  protocol.writeText("stderr", "::warning::no newline");
  expect(Exit.isFailure(Effect.runSyncExit(protocol.end("stderr")))).toBe(true);
  expect(protocol.events).toEqual([]);

  const closed = fixture();
  Effect.runSync(closed.end("stdout"));
  expect(Exit.isFailure(Effect.runSyncExit(closed.end("stdout")))).toBe(true);
  expect(closed.events).toEqual([]);
});

test("groups and annotation text stay inert even after decoding", () => {
  const parser = fixture();
  parser.writeText("stdout", "::group::output\n::notice::%0A::error::nested\n::endgroup::\ntail");
  Effect.runSync(parser.end("stdout"));
  expect(parser.events.map((event) => event.kind)).toEqual(["group", "notice", "endgroup", "line"]);
  expect(parser.events[1]?.text).not.toContain("::");
  expect(parser.events[1]?.text).not.toContain("\n");
  expect(parser.events[3]?.text).toBe("tail");
});

test("rejects invalid encoding, short stop tokens and oversized input frames", () => {
  for (const bytes of [Uint8Array.of(255, 10), encode("::stop-commands::error\n"), new Uint8Array(65537)]) {
    const parser = fixture();
    expect(Exit.isFailure(Effect.runSyncExit(parser.write("stderr", bytes)))).toBe(true);
    expect(parser.events).toEqual([]);
  }
});

test.each([
  ["line", "The legacy marker is ##["],
  ["warning", "::warning::The legacy marker is ##["],
] as const)("escapes literal legacy marker text in a %s without closing the stream", (kind, input) => {
  const parser = fixture();
  parser.writeText("stdout", input);
  parser.writeText("stdout", "\n::notice::continued\n");
  expect(parser.events).toEqual([
    { stream: "stdout", kind, text: "The legacy marker is %23%23[" },
    { stream: "stdout", kind: "notice", text: "continued" },
  ]);
});

test("redacts and escapes legacy examples inside modern annotations", () => {
  const parser = fixture();
  parser.writeText("stderr", "::add-mask::synthetic-value\n::notice::example ##[warning]synthetic-value\n");
  expect(parser.events).toHaveLength(1);
  expect(parser.events[0]?.text).toContain("example %23%23[warning]");
  expect(parser.events[0]?.text).not.toContain("synthetic-value");
});

test("refuses legacy controls even after a log prefix", () => {
  for (const line of ["  ##[unknown]data", "log ##[AdD-MaSk]data", "log ##[set-env name=X]data"]) {
    const parser = fixture();
    expect(Exit.isFailure(Effect.runSyncExit(parser.write("stdout", encode(`${line}\n`))))).toBe(true);
    expect(parser.events).toEqual([]);
  }
});
