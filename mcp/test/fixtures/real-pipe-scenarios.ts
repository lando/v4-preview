import { expect } from "bun:test";
import { Schema } from "effect";
import { type FramingCase, containsReplies, expectedReplies, ping } from "./framing-cases";
import { startPipe } from "./real-pipe-client";

export async function runFramingCase(command: readonly string[], cwd: string, row: FramingCase) {
  await using pipe = startPipe(command, cwd);
  await pipe.initialize();
  for (const write of row.writes) await pipe.sendRaw(write.bytes());
  if (row.closeInput === "before-replies") await pipe.closeInput();
  if (row.closeInput === "after-replies") {
    await pipe.waitFor(() => containsReplies(pipe.messages.slice(1), row.replies));
    if (row.usabilityPing) {
      await pipe.send(ping(21));
      await pipe.waitFor(() => pipe.messages.some((frame) => frame.id === 21));
    }
    await pipe.closeInput();
  }
  const clean = row.exit === "clean";
  expect(await pipe.finish()).toBe(clean ? 0 : 1);
  expect(pipe.diagnostics.at(-1)).toEqual(
    clean
      ? { event: "serverExit", exit: "Success" }
      : { event: "serverExit", exit: "Failure", interruptedOnly: false, error: row.exit },
  );
  const observed = pipe.messages.slice(1);
  const expected = expectedReplies(row);
  expect(observed).toHaveLength(expected.length);
  expect(containsReplies(observed, expected)).toBe(true);
}

export async function successfulCall(pipe: ReturnType<typeof startPipe>, id: string) {
  await pipe.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "app:info" } });
  const message = await pipe.response(id);
  const result = Schema.decodeUnknownSync(
    Schema.Struct({
      isError: Schema.Boolean,
      structuredContent: Schema.JsonObject,
      content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
    }),
  )(message.result);
  expect(message.error).toBeUndefined();
  expect(result.isError).toBe(false);
  expect(result.structuredContent.ok).toBe(true);
  expect(result.structuredContent.result).toEqual({ value: "real-pipe", items: [2, 7] });
  expect(result.content).toHaveLength(1);
  expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual(result.structuredContent);
}

export async function immediateEof(command: readonly string[], cwd: string) {
  await using pipe = startPipe(command, cwd);
  await pipe.sendRaw(
    [
      {
        jsonrpc: "2.0",
        id: "initialize",
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "real-pipe-test", version: "1" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: "call", method: "tools/call", params: { name: "app:info" } },
    ]
      .map((message) => `${JSON.stringify(message)}\n`)
      .join(""),
  );
  await pipe.closeInput();
  expect(await pipe.finish()).toBe(0);
  expect(pipe.messages.map((message) => message.id)).toEqual(["initialize", "call"]);
  expect(pipe.messages[0]?.result).toMatchObject({ serverInfo: { name: "lando" } });
  expect(pipe.messages[1]?.result).toMatchObject({
    isError: false,
    structuredContent: { ok: true, result: { value: "real-pipe", items: [2, 7] } },
  });
  expect(pipe.diagnostics).toEqual([
    { event: "finalized", kind: "runtime" },
    { event: "serverExit", exit: "Success" },
  ]);
}

export async function inFlightAtShutdown(
  command: readonly string[],
  cwd: string,
  scenario: { readonly kind: "tool" | "resource"; readonly shutdown: "EOF" | "SIGTERM" | "cancel" },
) {
  // Given a real pipe with active yielding work and a queued tool behind maxConcurrent=1.
  await using pipe = startPipe(command, cwd);
  await pipe.initialize();
  const { kind, shutdown } = scenario;
  await pipe.send({
    jsonrpc: "2.0",
    id: "active",
    method: kind === "tool" ? "tools/call" : "resources/read",
    params: kind === "tool" ? { name: "app:logs" } : { uri: "lando://real-pipe/follow" },
  });
  await pipe.waitFor(
    () => pipe.diagnostics.some((entry) => entry.event === "started" && entry.kind === kind),
    "stderr",
  );
  if (kind === "tool") {
    await pipe.send({ jsonrpc: "2.0", id: "queued", method: "tools/call", params: { name: "app:exec" } });
  }
  await pipe.send({ jsonrpc: "2.0", id: "barrier", method: "ping" });
  expect(await pipe.response("barrier")).toEqual({ jsonrpc: "2.0", id: "barrier", result: {} });

  // When EOF drains the session, or an OS signal or explicit cancellation abandons the requests.
  switch (shutdown) {
    case "EOF":
      await pipe.closeInput();
      break;
    case "SIGTERM":
      pipe.child.kill("SIGTERM");
      break;
    case "cancel":
      if (kind === "tool") {
        await pipe.send({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: "queued" },
        });
      }
      await pipe.send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: "active" },
      });
      await pipe.waitFor(
        () => pipe.diagnostics.some((entry) => entry.event === "finalized" && entry.kind === kind),
        "stderr",
      );
      await successfulCall(pipe, "after-cancel");
      await pipe.send({ jsonrpc: "2.0", id: "after-cancel-ping", method: "ping" });
      expect(await pipe.response("after-cancel-ping")).toEqual({
        jsonrpc: "2.0",
        id: "after-cancel-ping",
        result: {},
      });
      await pipe.closeInput();
      break;
  }

  // Then all readers reach EOF and cleanup runs once. EOF answers every request read before it
  // exactly once; abandonment sends no reply of any kind for either id.
  expect(await pipe.finish()).toBe(0);
  const replies = pipe.messages.filter((message) => message.id === "active" || message.id === "queued");
  const drained = shutdown === "EOF";
  expect(replies.map((message) => message.id)).toEqual(
    drained ? (kind === "tool" ? ["active", "queued"] : ["active"]) : [],
  );
  for (const reply of replies) expect(reply.error).toBeUndefined();
  if (drained && kind === "tool")
    expect(replies.map((reply) => reply.result)).toMatchObject([
      { isError: false, structuredContent: { ok: true, command: "app:logs" } },
      { isError: false, structuredContent: { ok: true, command: "app:exec" } },
    ]);
  expect(pipe.diagnostics.filter((entry) => entry.event === "started")).toEqual([{ event: "started", kind }]);
  expect(pipe.diagnostics.filter((entry) => entry.event === "queuedExecuted")).toEqual(
    drained && kind === "tool" ? [{ event: "queuedExecuted" }] : [],
  );
  expect(pipe.diagnostics.filter((entry) => entry.event === "finalized")).toEqual([
    { event: "finalized", kind },
    { event: "finalized", kind: "runtime" },
  ]);
  const exits = pipe.diagnostics.filter((entry) => entry.event === "serverExit");
  expect(exits).toHaveLength(1);
  if (shutdown === "SIGTERM") {
    expect(exits[0]).toMatchObject({ event: "serverExit", exit: "Failure", interruptedOnly: true });
    expect(exits[0]?.error).toBeUndefined();
  } else {
    expect(exits).toEqual([{ event: "serverExit", exit: "Success" }]);
  }
  if (shutdown === "cancel")
    expect(pipe.messages.filter((message) => message.id === "after-cancel")).toHaveLength(1);
}
