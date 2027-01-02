import { expect, test } from "bun:test";
import { LIVE_PAYLOAD_HOLD_MILLIS } from "@lando/redaction/attributed-payload";
import { createHostShellOutput } from "../../src/services/host-shell-output.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// A manual clock and timer: expiry fires only when the test advances time,
// so waiting on output never depends on the host environment's secrets.
const harness = (values: ReadonlyArray<string>) => {
  const emitted: Array<readonly [string, string]> = [];
  let now = 0;
  let pending: { readonly at: number; readonly callback: () => void } | undefined;
  const output = createHostShellOutput({
    getValues: () => values,
    emit: (channel, bytes) => emitted.push([channel, decoder.decode(bytes)]),
    now: () => now,
    scheduleExpiry: (delayMillis, callback) => {
      const entry = { at: now + delayMillis, callback };
      pending = entry;
      return () => {
        if (pending === entry) pending = undefined;
      };
    },
  });
  return {
    output,
    emitted,
    timerArmed: () => pending !== undefined,
    advance: (millis: number) => {
      now += millis;
      while (pending !== undefined && pending.at <= now) {
        const { callback } = pending;
        pending = undefined;
        callback();
      }
    },
  };
};

test("a prompt ending in a possible secret prefix shows in full after the hold", () => {
  const { output, emitted, advance, timerArmed } = harness(["dH-secret-value"]);

  output.write("stdout", encoder.encode("started"));
  expect(emitted).toEqual([["stdout", "starte"]]);
  expect(timerArmed()).toBe(true);

  advance(LIVE_PAYLOAD_HOLD_MILLIS - 1);
  expect(emitted).toEqual([["stdout", "starte"]]);

  advance(1);
  expect(emitted).toEqual([
    ["stdout", "starte"],
    ["stdout", "d"],
  ]);
  expect(timerArmed()).toBe(false);
  // Capture and last-byte accounting include the released tail.
  expect(output.capturedText("stdout")).toBe("started");
  expect(output.lastEmittedByte()).toBe("d".charCodeAt(0));
});

test("a secret split across a quiet period stays masked", () => {
  const { output, emitted, advance } = harness(["dH-secret-value"]);

  output.write("stdout", encoder.encode("started"));
  advance(LIVE_PAYLOAD_HOLD_MILLIS);
  output.write("stdout", encoder.encode("H-secret-value\n"));
  output.flush();

  expect(emitted.map(([, text]) => text).join("")).toBe("starte" + "d[redacted]\n");
  expect(output.capturedText("stdout")).toBe("started[redacted]\n");
});

test("flush cancels the expiry timer and releases the tail as written", () => {
  const { output, emitted, advance, timerArmed } = harness(["dH-secret-value"]);

  output.write("stderr", encoder.encode("started"));
  output.flush();
  expect(timerArmed()).toBe(false);
  expect(emitted.map(([, text]) => text).join("")).toBe("started");

  advance(LIVE_PAYLOAD_HOLD_MILLIS * 2);
  expect(emitted.map(([, text]) => text).join("")).toBe("started");
});

test("a longer held prefix expires masked instead of truncating the line", () => {
  const { output, emitted, advance } = harness(["split-secret"]);

  output.write("stdout", encoder.encode("value: split-"));
  expect(emitted).toEqual([["stdout", "value: "]]);

  advance(LIVE_PAYLOAD_HOLD_MILLIS);
  expect(emitted).toEqual([
    ["stdout", "value: "],
    ["stdout", "[redacted]"],
  ]);

  output.write("stdout", encoder.encode("secret\n"));
  output.flush();
  expect(output.capturedText("stdout")).toBe("value: [redacted]\n");
});

test("flush is terminal and idempotent", () => {
  const { output, emitted } = harness(["dH-secret-value"]);
  output.write("stdout", encoder.encode("started"));
  output.flush();
  output.flush();
  expect(emitted.map(([, text]) => text).join("")).toBe("started");
  expect(() => output.write("stdout", encoder.encode("more"))).toThrow("already flushed");
});

test("a throwing emit leaves the hold timer armed and a failed expiry tick retries", () => {
  const emitted: string[] = [];
  let now = 0;
  let pending: { readonly at: number; readonly callback: () => void } | undefined;
  let refuse = true;
  const output = createHostShellOutput({
    getValues: () => ["dH-secret-value"],
    emit: (_channel, bytes) => {
      const text = decoder.decode(bytes);
      if (refuse && text === "d") throw new Error("terminal refused");
      emitted.push(text);
    },
    now: () => now,
    scheduleExpiry: (delayMillis, callback) => {
      const entry = { at: now + delayMillis, callback };
      pending = entry;
      return () => {
        if (pending === entry) pending = undefined;
      };
    },
  });
  const advance = (millis: number) => {
    now += millis;
    while (pending !== undefined && pending.at <= now) {
      const { callback } = pending;
      pending = undefined;
      callback();
    }
  };

  output.write("stdout", encoder.encode("started"));
  expect(emitted).toEqual(["starte"]);
  // The expiry delivery throws; the timer rearms for one hold window.
  expect(() => advance(LIVE_PAYLOAD_HOLD_MILLIS)).toThrow("terminal refused");
  expect(pending).toBeDefined();
  refuse = false;
  advance(LIVE_PAYLOAD_HOLD_MILLIS - 1);
  expect(emitted).toEqual(["starte"]);
  advance(1);
  expect(emitted).toEqual(["starte", "d"]);
  expect(output.capturedText("stdout")).toBe("started");
});

test("a throwing write delivery still arms expiry for the held tail", () => {
  const emitted: string[] = [];
  let now = 0;
  let pending: { readonly at: number; readonly callback: () => void } | undefined;
  let refuse = true;
  const output = createHostShellOutput({
    getValues: () => ["dH-secret-value"],
    emit: (_channel, bytes) => {
      if (refuse) throw new Error("terminal refused");
      emitted.push(decoder.decode(bytes));
    },
    now: () => now,
    scheduleExpiry: (delayMillis, callback) => {
      const entry = { at: now + delayMillis, callback };
      pending = entry;
      return () => {
        if (pending === entry) pending = undefined;
      };
    },
  });

  expect(() => output.write("stdout", encoder.encode("started"))).toThrow("terminal refused");
  expect(pending).toBeDefined();
  refuse = false;
  now += LIVE_PAYLOAD_HOLD_MILLIS;
  const { callback } = pending ?? {};
  pending = undefined;
  callback?.();
  // The refused run retries ahead of the expired tail, in order.
  expect(emitted).toEqual(["starte", "d"]);
});
