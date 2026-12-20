import { expect, test } from "bun:test";
import type { EventError } from "@lando/sdk/errors";
import { REDACTED } from "@lando/sdk/secrets";
import { Renderer } from "@lando/sdk/services";
import { uiDocument } from "@lando/sdk/ui";
import { Effect } from "effect";
import { withPromptOutput, withRunOutput } from "../../src/cli/run-output";
import { recordingRenderer } from "./run-output-fixture";

type Channel = "stdout" | "stderr";
type Write = { readonly channel: Channel; readonly chunk: string | Uint8Array };
type Step =
  | (Write & { readonly kind: "write" })
  | { readonly kind: "message"; readonly text: string }
  | { readonly kind: "document"; readonly channel: Channel; readonly text: string }
  | { readonly kind: "lease"; readonly steps: readonly Step[] };

const rng = (seed: number) => {
  let state = seed >>> 0;
  return (limit: number): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let drawn = state;
    drawn = Math.imul(drawn ^ (drawn >>> 15), drawn | 1);
    drawn ^= drawn + Math.imul(drawn ^ (drawn >>> 7), drawn | 61);
    return Math.floor((((drawn ^ (drawn >>> 14)) >>> 0) / 4_294_967_296) * limit);
  };
};
const encode = (text: string) => new TextEncoder().encode(text);
const bytesOf = (chunk: Write["chunk"]) => (typeof chunk === "string" ? encode(chunk) : chunk);
const selectFd = (draw: ReturnType<typeof rng>): Channel => (draw(2) === 0 ? "stdout" : "stderr");

const run = (steps: readonly Step[], secret: string, merged: boolean) => {
  const fixture = recordingRenderer({ stdoutIsTTY: merged });
  const writes = (sequence: readonly Step[]) =>
    Effect.gen(function* (): Effect.fn.Return<void, EventError, Renderer> {
      const { message, output } = yield* Renderer;
      for (const step of sequence) {
        switch (step.kind) {
          case "write":
            yield* output[step.channel](step.chunk);
            break;
          case "message":
            yield* message.info(step.text);
            break;
          case "document":
            yield* output.document(uiDocument({ title: step.text }), { channel: step.channel });
            break;
          case "lease":
            yield* withPromptOutput(() => writes(step.steps));
            break;
          default:
            return step satisfies never;
        }
      }
    });
  return Effect.runPromise(fixture.provide(withRunOutput(writes(steps), { redactionTokens: [secret] }))).then(
    () => fixture.transcript,
  );
};

const generate = (seed: number, merged: boolean) => {
  const draw = rng(seed);
  const secret = `fuzz-canary-${draw(10007)}-sensitive`;
  const steps: Step[] = [];
  const expected: Awaited<ReturnType<typeof run>> = [];
  for (let index = 0; index < 6 + draw(8); index++) {
    const first = selectFd(draw);
    const second = selectFd(draw);
    const write = (channel: Channel, text: string) => ({
      kind: "write" as const,
      channel,
      chunk: draw(2) === 0 ? text : encode(text),
    });
    const split = 1 + draw(secret.length - 1);
    const before = `§${index}«`;
    const after = `»${index}€\n`;
    const lead = write(first, before + secret.slice(0, split));
    const rest = write(second, secret.slice(split) + after);
    const typeOf = (step: Write, text: string) => (typeof step.chunk === "string" ? text : encode(text));
    steps.push(lead);
    expected.push({ channel: first, chunk: typeOf(lead, before + REDACTED) });
    switch (draw(3)) {
      case 0: {
        const channel = merged ? selectFd(draw) : first;
        const text = `doc ${index}\n`;
        steps.push({ kind: "document", channel, text });
        expected.push({ channel: `${channel}-document`, chunk: text });
        break;
      }
      case 1: {
        const text = `note ${index}\n`;
        steps.push({ kind: "message", text });
        const note = { channel: "message", chunk: text } as const;
        expected.push(note);
        break;
      }
    }
    steps.push(rest);
    expected.push({ channel: second, chunk: typeOf(rest, after) });
  }
  const rechunked = steps.flatMap((step): readonly Step[] => {
    if (step.kind !== "write") return [step];
    const parts: Step[] = [];
    if (typeof step.chunk === "string") {
      const units = [...step.chunk];
      for (let cursor = 0; cursor < units.length; ) {
        const next = cursor + 1 + draw(7);
        parts.push({ ...step, chunk: units.slice(cursor, next).join("") });
        cursor = next;
      }
    } else {
      for (let cursor = 0; cursor < step.chunk.length; ) {
        const next = cursor + 1 + draw(7);
        parts.push({ ...step, chunk: step.chunk.slice(cursor, next) });
        cursor = next;
      }
    }
    return parts;
  });
  const leased: Step[] = [];
  for (let cursor = 0; cursor < rechunked.length; ) {
    const next = cursor + 1 + draw(7);
    const part = rechunked.slice(cursor, next);
    if (draw(2) === 0) leased.push(...part);
    else leased.push({ kind: "lease", steps: part });
    cursor = next;
  }
  return { steps, rechunked, leased, secret, expected };
};

// Renderer call boundaries can change, but each byte keeps its order, fd, and input type.
const typedBytes = (transcript: Awaited<ReturnType<typeof run>>) =>
  transcript.flatMap(({ channel, chunk }) =>
    Array.from(
      bytesOf(chunk),
      (byte) => `${channel}:${typeof chunk === "string" ? "text" : "bytes"}:${byte}`,
    ),
  );

test.each([true, false])(
  "random re-chunking preserves the ordered transcript (merged=%s)",
  async (merged) => {
    for (let seed = 0x6c11_0000; seed < 0x6c11_0028; seed++) {
      const { steps, rechunked, leased, secret, expected } = generate(seed, merged);
      const original = await run(steps, secret, merged);
      const fragmented = await run(rechunked, secret, merged);
      const deferred = await run(leased, secret, merged);

      const context = `seed=${seed.toString(16)}, merged=${merged}`;
      expect(typedBytes(original), context).toEqual(typedBytes(expected));
      expect(typedBytes(fragmented), context).toEqual(typedBytes(original));
      expect(typedBytes(deferred), context).toEqual(typedBytes(original));
      for (const channel of [undefined, "stdout", "stderr"] as const) {
        const bytes = fragmented.filter((write) => channel === undefined || write.channel === channel);
        expect(Buffer.concat(bytes.map(({ chunk }) => bytesOf(chunk))).includes(secret), context).toBe(false);
      }
    }
  },
);
