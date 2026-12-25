import { Buffer } from "node:buffer";
import { RedactionValues } from "@lando/redaction/service";
import type { CommandOutput, CommandOutputChunk } from "@lando/sdk/schema";
import { type Redactor, type TieredRedactionValues, createSecretRedactor } from "@lando/sdk/secrets";
import { MAX_OUTBOUND_QUEUED_BYTES, stdioTransportError } from "./stdio-limits";

export const DEFAULT_OUTPUT_BYTES = 128 * 1024;
const wireBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
const contribution = (chunk: CommandOutputChunk): number => {
  const encoded = JSON.stringify(chunk);
  return Buffer.byteLength(encoded, "utf8") + wireBytes(encoded) + 4;
};
const emptyOutput = JSON.stringify({ chunks: [], truncated: false });
const OUTPUT_CHUNK_BUDGET =
  DEFAULT_OUTPUT_BYTES - Buffer.byteLength(emptyOutput, "utf8") - wireBytes(emptyOutput);

const hasClippedSecret = (prefix: Uint8Array, values: readonly Uint8Array[]): boolean => {
  if (prefix.length === 0) return false;
  const borders = new Uint32Array(prefix.length);
  for (let index = 1, matched = 0; index < prefix.length; index++) {
    while (matched > 0 && prefix[matched] !== prefix[index]) matched = borders[matched - 1] ?? 0;
    if (prefix[matched] === prefix[index]) matched++;
    borders[index] = matched;
  }
  for (const value of values) {
    let matched = 0;
    for (let index = 1; index < value.length; index++) {
      while (matched > 0 && (matched === prefix.length || prefix[matched] !== value[index])) {
        matched = borders[matched - 1] ?? 0;
      }
      if (prefix[matched] === value[index]) matched++;
    }
    if (matched > 0) return true;
  }
  return false;
};

export class OutputCapture {
  readonly #chunks: CommandOutputChunk[] = [];
  #bytes = 0;
  #truncated = false;
  readonly #values: () => Iterable<string> | TieredRedactionValues;
  readonly #bodyRedactor: Redactor | undefined;
  #knownValues: RedactionValues | undefined;
  #knownSubstring: RedactionValues | undefined;
  #resultValues = new RedactionValues();
  #prepared = false;
  #profileChanged = false;

  constructor(values: () => Iterable<string> | TieredRedactionValues = () => [], bodyRedactor?: Redactor) {
    this.#values = values;
    this.#bodyRedactor = bodyRedactor;
  }

  append(
    chunk: CommandOutputChunk,
    originalText: string,
    profileChanged = chunk.chunk !== originalText,
  ): void {
    if (this.#prepared) throw stdioTransportError("MCP final output capture is already finalized.");
    if (this.#knownValues === undefined) {
      const values = this.#currentValues();
      this.#knownSubstring = values.substring;
      this.#knownValues = new RedactionValues([...values.substring, ...values.wholeToken]);
    }
    // Only retain the lost-context bit, never the pre-profile text, even after chunk eviction.
    this.#profileChanged ||= profileChanged;
    this.#chunks.push(Object.freeze({ ...chunk }));
    this.#bytes += contribution(chunk);
    this.#fit(OUTPUT_CHUNK_BUDGET);
  }

  redactValues(values: readonly string[]): void {
    if (this.#prepared) throw stdioTransportError("MCP final output capture is already finalized.");
    this.#resultValues = new RedactionValues(values);
  }

  #currentValues() {
    const values = this.#values();
    const tiers = "substring" in values ? values : { substring: values, wholeToken: [] };
    return {
      substring: new RedactionValues([...tiers.substring, ...this.#resultValues]),
      wholeToken: new RedactionValues(tiers.wholeToken),
    };
  }

  #prepare(redactor: Redactor): void {
    if (this.#prepared) return;
    this.#prepared = true;
    const tiers = this.#currentValues();
    const values = Array.from(new RedactionValues([...tiers.substring, ...tiers.wholeToken])).filter(
      (value) => value.length > 0,
    );
    const texts = new Map<string, string>();
    for (const frame of this.#chunks) {
      const key = JSON.stringify([frame._tag, frame.service, frame.source]);
      texts.set(key, (texts.get(key) ?? "") + frame.chunk);
    }
    const valueBytes = values.reduce((sum, value) => sum + Buffer.byteLength(value, "utf8"), 0);
    const lateValues = values.filter(
      (value) =>
        !this.#knownValues?.has(value) || (tiers.substring.has(value) && !this.#knownSubstring?.has(value)),
    );
    if (
      (this.#profileChanged && lateValues.length > 0) ||
      valueBytes * Math.max(1, texts.size) > MAX_OUTBOUND_QUEUED_BYTES
    ) {
      this.#chunks.length = 0;
      this.#bytes = 0;
      this.#truncated = true;
      return;
    }
    const encoder = new TextEncoder();
    const lateBytes = lateValues.map((value) => encoder.encode(value));
    const omitted = new Set<string>();
    if (this.#truncated && lateBytes.length > 0) {
      // Lost context can contain a newly classified credential prefix; never return its possible suffix.
      for (const [key, text] of texts) {
        if (hasClippedSecret(encoder.encode(text), lateBytes)) omitted.add(key);
      }
    }
    const original = this.#chunks.splice(0);
    const replay = createSecretRedactor([], tiers.substring, tiers.wholeToken);
    const channels = new Map<string, Array<{ readonly frame: CommandOutputChunk; readonly index: number }>>();
    for (const frame of original) {
      const key = JSON.stringify([frame._tag, frame.service, frame.source]);
      if (omitted.has(key)) continue;
      const channel = channels.get(key) ?? [];
      channels.set(key, channel);
      channel.push({ frame, index: this.#chunks.length });
      this.#chunks.push(frame);
    }
    for (const channel of channels.values()) {
      const chunks = replay.redactChunks(channel.map(({ frame }) => frame.chunk));
      for (const [offset, chunk] of chunks.entries()) {
        const target = channel[offset];
        if (target !== undefined) this.#chunks[target.index] = { ...target.frame, chunk };
      }
    }
    for (let index = 0; index < this.#chunks.length; index++) {
      const frame = this.#chunks[index];
      if (frame === undefined) continue;
      this.#chunks[index] = Object.freeze({
        _tag: frame._tag,
        chunk: (this.#bodyRedactor ?? redactor).redactString(frame.chunk),
        ...(frame.service === undefined ? {} : { service: redactor.redactString(frame.service) }),
        ...(frame.source === undefined ? {} : { source: redactor.redactString(frame.source) }),
      });
    }
    this.#bytes = this.#chunks.reduce((sum, frame) => sum + contribution(frame), 0);
    this.#fit(OUTPUT_CHUNK_BUDGET);
  }

  #fit(budget: number): void {
    while (this.#bytes > budget && this.#chunks.length > 0) {
      const first = this.#chunks.shift();
      if (first === undefined) break;
      this.#bytes -= contribution(first);
      this.#truncated = true;
      const available = budget - this.#bytes;
      if (available <= contribution({ ...first, chunk: "" })) continue;
      let low = 0;
      let high = first.chunk.length;
      let retained: CommandOutputChunk | undefined;
      while (low <= high) {
        const length = Math.floor((low + high) / 2);
        let start = first.chunk.length - length;
        const unit = first.chunk.charCodeAt(start);
        if (start > 0 && unit >= 0xdc00 && unit <= 0xdfff) start++;
        const candidate = { ...first, chunk: first.chunk.slice(start) };
        if (contribution(candidate) <= available) {
          retained = candidate;
          low = length + 1;
        } else high = length - 1;
      }
      if (retained !== undefined && retained.chunk.length > 0) {
        this.#chunks.unshift(Object.freeze(retained));
        this.#bytes += contribution(retained);
      }
    }
  }

  snapshot(redactor: Redactor): CommandOutput {
    this.#prepare(redactor);
    return {
      chunks: this.#chunks.map((chunk) => ({ ...chunk })),
      truncated: this.#truncated,
    };
  }
}
