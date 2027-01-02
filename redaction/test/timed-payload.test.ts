import { describe, expect, test } from "bun:test";
import { createTimedPayload } from "@lando/redaction/timed-payload";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const values = ["dH-secret-value"];

/** A timed payload on a manual clock; `fire` runs the next scheduled tick. */
const harness = (emit: (source: "stdout", bytes: Uint8Array) => void) => {
  let now = 0;
  const scheduled: Array<{ readonly delay: number; readonly callback: () => void; cancelled: boolean }> = [];
  const payload = createTimedPayload<"stdout">({
    getValues: () => values,
    emit,
    now: () => now,
    scheduleExpiry: (delay, callback) => {
      const entry = { delay, callback, cancelled: false };
      scheduled.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  });
  const pendingTicks = () => scheduled.filter((entry) => !entry.cancelled);
  return {
    payload,
    pendingTicks,
    fire: () => {
      const entry = pendingTicks()[0];
      if (entry === undefined) throw new Error("No expiry tick is scheduled.");
      entry.cancelled = true;
      now += entry.delay;
      entry.callback();
    },
  };
};

describe("createTimedPayload delivery retry", () => {
  test("a refused deferred drain rearms a tick that retries the queued tail once", () => {
    // Given an emit that only queues, as the service shell's does: the
    // real write is a later drain the expiry tick cannot see fail.
    const queued: string[] = [];
    const delivered: string[] = [];
    let refuse = false;
    const { payload, pendingTicks, fire } = harness((_source, bytes) => {
      queued.push(decoder.decode(bytes));
    });
    const drain = () => {
      while (queued.length > 0) {
        if (refuse) throw new Error("terminal refused");
        delivered.push(queued.shift() ?? "");
      }
    };

    payload.write("stdout", encoder.encode("started"));
    drain();
    expect(delivered).toEqual(["starte"]);
    expect(payload.deadline()).toBe(500);

    // When the expiry tick queues the prompt tail and the drain refuses it.
    refuse = true;
    fire();
    expect(queued).toEqual(["d"]);
    expect(() => drain()).toThrow("terminal refused");
    payload.deliveryFailed();

    // Then a retry tick is armed one hold window out, and the tail is
    // still queued exactly once for it.
    expect(payload.deadline()).toBe(1_000);
    expect(pendingTicks().map((entry) => entry.delay)).toEqual([500]);
    fire();
    expect(queued).toEqual(["d"]);
    expect(() => drain()).toThrow("terminal refused");
    payload.deliveryFailed();
    expect(payload.deadline()).toBe(1_500);

    refuse = false;
    fire();
    drain();
    expect(delivered).toEqual(["starte", "d"]);
    expect(payload.deadline()).toBeUndefined();
    expect(pendingTicks()).toEqual([]);
  });

  test("a throwing emit on expiry retries the released tail exactly once", () => {
    const delivered: string[] = [];
    let refuse = true;
    const { payload, pendingTicks, fire } = harness((_source, bytes) => {
      const text = decoder.decode(bytes);
      if (refuse && text === "d") throw new Error("terminal refused");
      delivered.push(text);
    });

    payload.write("stdout", encoder.encode("started"));
    expect(delivered).toEqual(["starte"]);
    expect(() => fire()).toThrow("terminal refused");

    // The refused tail keeps a retry deadline instead of being lost.
    expect(payload.deadline()).toBe(1_000);
    expect(pendingTicks().map((entry) => entry.delay)).toEqual([500]);

    refuse = false;
    fire();
    expect(delivered).toEqual(["starte", "d"]);
    expect(payload.deadline()).toBeUndefined();
    expect(pendingTicks()).toEqual([]);
  });

  test("a throwing emit on write arms a retry even with no hold", () => {
    const delivered: string[] = [];
    let refuse = true;
    const { payload, fire } = harness((_source, bytes) => {
      if (refuse) throw new Error("terminal refused");
      delivered.push(decoder.decode(bytes));
    });

    expect(() => payload.write("stdout", encoder.encode("hello\n"))).toThrow("terminal refused");
    expect(payload.deadline()).toBe(500);

    refuse = false;
    fire();
    expect(delivered).toEqual(["hello\n"]);
    expect(payload.deadline()).toBeUndefined();
  });

  test("flush may be retried after a throwing delivery and then is a no-op", () => {
    const delivered: string[] = [];
    let refuse = true;
    const { payload } = harness((_source, bytes) => {
      const text = decoder.decode(bytes);
      if (refuse && text === "d") throw new Error("terminal refused");
      delivered.push(text);
    });

    payload.write("stdout", encoder.encode("started"));
    expect(() => payload.flush()).toThrow("terminal refused");
    refuse = false;
    payload.flush();
    payload.flush();
    expect(delivered).toEqual(["starte", "d"]);
  });
});
