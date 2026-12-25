import { describe, expect, test } from "bun:test";
import { createOutputLineRedactor } from "@lando/redaction/line-stream";
import { createLiveChannel } from "@lando/redaction/live-channel";
import { createRedactor } from "@lando/sdk/secrets";
import {
  PLANTED_FORMS,
  type Rng,
  makeRng,
  plantSecret,
  visibleSecretLetters,
} from "./support/planted-secrets.ts";

const SEEDS = 4_000;
const encoder = new TextEncoder();
const scope = { redactor: createRedactor("secrets"), payloadValues: () => [] };

/** Feed `text` in random chunks and return what a paced line stream and a live channel print. */
const streamed = (text: string, rng: Rng): readonly string[] => {
  const bytes = encoder.encode(`${text}\n`);
  const lines = createOutputLineRedactor(scope);
  const live = createLiveChannel({ kind: "bytes", ...scope });
  const printed: string[] = [];
  for (let offset = 0; offset < bytes.length; ) {
    const end = Math.min(bytes.length, offset + 1 + rng.int(48));
    printed.push(...lines.write(bytes.subarray(offset, end)));
    live.feed(bytes.subarray(offset, end));
    offset = end;
  }
  printed.push(...lines.end());
  live.end();
  return [printed.join("\n"), live.queue.map(({ chunk }) => chunk).join("")];
};

const parses = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

describe("a planted secret", () => {
  test("never shows a character, in any spelling, through zero to three JSON encodings", () => {
    const seen = new Set<string>();
    for (let seed = 0; seed < SEEDS; seed += 1) {
      const rng = makeRng(seed);
      const planted = plantSecret(rng, 0);
      seen.add(`${planted.form}:${planted.depth}`);
      const complete = scope.redactor.redactString(planted.text);
      const outputs = [
        complete,
        scope.redactor.redactStringBounded?.(planted.text, 1 << 20) ?? "",
        ...streamed(planted.text, rng),
      ];
      for (const output of outputs) {
        expect(output, `seed ${seed}: ${planted.text}`).toContain("[redacted]");
        expect(visibleSecretLetters(output), `seed ${seed}: ${planted.text}\n=> ${output}`).toBe(0);
      }
      if (planted.document) expect(parses(complete), `seed ${seed}: ${complete}`).toBe(true);
    }
    expect(seen.size).toBe(PLANTED_FORMS.length * 4);
  });

  test("leaves the construct a prefix holds open exactly as written, wherever the text is cut", () => {
    let held = 0;
    for (let seed = 0; seed < SEEDS; seed += 1) {
      const rng = makeRng(seed);
      const { text: whole } = plantSecret(rng, seed % 2);
      const prefix = whole.slice(0, 1 + rng.int(whole.length));
      const { text, open } = scope.redactor.redactPrefix(prefix);
      if (open === undefined) continue;
      held += 1;
      expect(prefix.endsWith(text.slice(open.start)), `seed ${seed}: ${prefix}\n=> ${text}`).toBe(true);
    }
    expect(held).toBeGreaterThan(SEEDS / 10);
  });

  test("leaves one stable output when the quotes around it are mis-paired", () => {
    for (let seed = 0; seed < SEEDS; seed += 1) {
      const planted = plantSecret(makeRng(seed), 1);
      const complete = scope.redactor.redactString(planted.text);
      expect(scope.redactor.redactString(complete), `seed ${seed}: ${planted.text}`).toBe(complete);
      expect(scope.redactor.redactStringBounded?.(planted.text, 1 << 20), `seed ${seed}`).toBe(complete);
    }
  });
});
