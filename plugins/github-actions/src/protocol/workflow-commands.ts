import { type Redactor, isUsableExactRedactionValue } from "@lando/sdk/secrets";
import { Effect } from "effect";
import { safeText } from "../diagnostics.ts";
import { protocolError } from "./error.ts";

type Stream = "stdout" | "stderr";
const displayCommands = ["debug", "notice", "warning", "error", "group", "endgroup"] as const;
type Observation = {
  readonly stream: Stream;
  readonly kind: "line" | (typeof displayCommands)[number];
  readonly text: string;
};
type Result = Effect.Effect<void, ReturnType<typeof protocolError>>;
interface WorkflowCommands {
  readonly write: (stream: Stream, bytes: Uint8Array) => Result;
  readonly end: (stream: Stream) => Result;
}

interface Controls {
  readonly registerValues: (values: readonly string[]) => Effect.Effect<void>;
  readonly forProfile: (profile: "secrets") => Effect.Effect<Redactor>;
  readonly observe: (event: Observation) => Effect.Effect<void>;
}

const lineLimit = 64 * 1024;
const frame = () => ({ bytes: new Uint8Array(lineLimit), length: 0, ended: false });
const decodeData = (data: string) =>
  data.replaceAll("%0D", "\r").replaceAll("%0A", "\n").replaceAll("%25", "%");

/**
 * One ordered caller per step keeps each input immutable until write completes.
 * Observations contain only the redacted message and kind. Annotation properties stay private.
 */
export const makeWorkflowCommands = (controls: Controls): WorkflowCommands => {
  const frames = { stdout: frame(), stderr: frame() };
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let stopped: string | undefined;
  const encoder = new TextEncoder();
  let masks = 0;
  let observations = 0;
  let remaining = 1024 * 1024;
  let ready = true;
  const line = Effect.fnUntraced(function* (stream: Stream, terminated: boolean) {
    const state = frames[stream];
    let text: string;
    try {
      text = decoder.decode(state.bytes.subarray(0, state.length));
    } catch {
      return yield* protocolError("invalid-command");
    }
    state.bytes.fill(0, 0, state.length);
    state.length = 0;
    if (terminated && text.endsWith("\r")) text = text.slice(0, -1);
    if (/[\r\0]/u.test(text)) return yield* protocolError("invalid-command");
    const control = text.trimStart();
    let kind: Observation["kind"] = "line";
    if (control.startsWith("::")) {
      if (!terminated) return yield* protocolError("invalid-command");
      if (stopped !== undefined) {
        if (text === `::${stopped}::`) stopped = undefined;
        // A stopped control may itself contain a would-be mask or resume token.
        return;
      }
      const command = /^::([A-Za-z-]+)( [^:]*)?::(.*)$/su.exec(control);
      if (!command) return yield* protocolError("invalid-command");
      const name = command[1]?.toLowerCase();
      const data = decodeData(command[3] ?? "");
      if (name === "add-mask" || name === "stop-commands") {
        if (command[2] || !data.trim()) return yield* protocolError("invalid-command");
        if (name === "stop-commands" && !/^[A-Za-z0-9_-]{32,128}$/u.test(data))
          return yield* protocolError("invalid-command");
        if (data.length > 1024) return yield* protocolError("limit");
        const values = [...new Set([data, ...data.trim().split(/\s+/u)])];
        masks += values.length;
        if (masks > 128 || values.some((value) => !isUsableExactRedactionValue(value)))
          return yield* protocolError("limit");
        yield* controls.registerValues(values);
        if (name === "stop-commands") stopped = data;
        return;
      }
      const display = displayCommands.find((value) => value === name);
      if (!display) return yield* protocolError("invalid-command");
      kind = display;
      text = data;
    } else {
      // The runner tries modern commands first, then scans for legacy controls after log prefixes.
      // Keep rejecting leading controls even when malformed. A bare marker in prose is display text.
      const legacy = control.indexOf("##[");
      if (legacy >= 0 && stopped !== undefined) return;
      if (legacy === 0 || (legacy > 0 && control.includes("]", legacy + 3)))
        return yield* protocolError("invalid-command");
    }
    if (++observations > 4096) return yield* protocolError("limit");
    const redactor = yield* controls.forProfile("secrets");
    const filtered = redactor.redactStringBounded?.(text, lineLimit);
    if (filtered === undefined) return yield* protocolError("limit");
    const safe = safeText(filtered).replaceAll("::", "%3A%3A").replaceAll("##[", "%23%23[");
    const size = encoder.encode(safe).length;
    remaining -= size;
    if (size > lineLimit || remaining < 0) return yield* protocolError("limit");
    yield* controls.observe({ stream, kind, text: safe });
  });

  // Keep the parser closed on interruption or malformed input, even if the caller catches the error.
  const consume = Effect.fnUntraced(function* (stream: Stream, bytes?: Uint8Array) {
    const state = frames[stream];
    if (!ready) return yield* protocolError("invalid-stream");
    ready = false;
    if (!state || state.ended) return yield* protocolError("invalid-stream");
    if (bytes === undefined) {
      state.ended = true;
      if (state.length) yield* line(stream, false);
      if (frames.stdout.ended && frames.stderr.ended && stopped !== undefined)
        return yield* protocolError("invalid-command");
    } else {
      if (bytes.length > lineLimit) return yield* protocolError("limit");
      let start = 0;
      while (start < bytes.length) {
        const lf = bytes.indexOf(10, start);
        const end = lf < 0 ? bytes.length : lf;
        if (state.length + end - start > lineLimit) return yield* protocolError("limit");
        state.bytes.set(bytes.subarray(start, end), state.length);
        state.length += end - start;
        if (lf >= 0) yield* line(stream, true);
        start = end + 1;
      }
    }
    ready = true;
  });
  return {
    write: (stream: Stream, bytes: Uint8Array) => consume(stream, bytes),
    end: (stream: Stream) => consume(stream),
  };
};
