/**
 * `mariadb-dump` starts every dump with a sandbox line (CVE-2024-21096): MariaDB 10.5.25, 10.6.18,
 * 10.11.8, 11.0.6, 11.1.5, 11.2.4, and 11.4.2 write the `/*!` form, and later releases the `/*M!`
 * form, each followed by a space and a newline. Its `\-` is a client command that only MariaDB
 * clients from those releases on understand. Matching is on raw bytes, so a dump in any encoding
 * passes through unchanged.
 */
const SANDBOX_LINES = [
  "/*!999999\\- enable the sandbox mode */",
  "/*M!999999\\- enable the sandbox mode */",
].map((line) => new TextEncoder().encode(line));

const SPACE = 0x20;
const LF = 0x0a;
const CR = 0x0d;

/** Bytes that always settle a match: the longer form, a space, and CRLF. */
export const SANDBOX_LINE_PEEK_BYTES = Math.max(...SANDBOX_LINES.map((line) => line.byteLength)) + 3;

type SandboxLineMatch =
  | { readonly kind: "pending" }
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly length: number };

const matchLine = (bytes: Uint8Array, line: Uint8Array): SandboxLineMatch => {
  const compared = Math.min(bytes.byteLength, line.byteLength);
  for (let index = 0; index < compared; index++) {
    if (bytes[index] !== line[index]) return { kind: "absent" };
  }
  let end = line.byteLength;
  if (bytes.byteLength > end && bytes[end] === SPACE) end += 1;
  if (bytes.byteLength <= end) return { kind: "pending" };
  if (bytes[end] === LF) return { kind: "present", length: end + 1 };
  if (bytes[end] !== CR) return { kind: "absent" };
  if (bytes.byteLength === end + 1) return { kind: "pending" };
  return bytes[end + 1] === LF ? { kind: "present", length: end + 2 } : { kind: "absent" };
};

/** Whether `bytes` start with a sandbox line, or are too short to tell. */
export const matchSandboxLine = (bytes: Uint8Array): SandboxLineMatch => {
  let pending = false;
  for (const line of SANDBOX_LINES) {
    const match = matchLine(bytes, line);
    if (match.kind === "present") return match;
    if (match.kind === "pending") pending = true;
  }
  return pending ? { kind: "pending" } : { kind: "absent" };
};

const concatBytes = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  const output = new Uint8Array(left.byteLength + right.byteLength);
  output.set(left);
  output.set(right, left.byteLength);
  return output;
};

/** Drops a leading sandbox line; every other byte passes through unchanged. */
export const stripSandboxLine = (): TransformStream<Uint8Array, Uint8Array> => {
  // Leading bytes held until they settle the match; undefined once settled.
  let head: Uint8Array | undefined = new Uint8Array();
  return new TransformStream<Uint8Array, Uint8Array>({
    transform: (chunk, controller) => {
      if (head === undefined) {
        controller.enqueue(chunk);
        return;
      }
      const bytes = head.byteLength === 0 ? chunk : concatBytes(head, chunk);
      const match = matchSandboxLine(bytes);
      if (match.kind === "pending") {
        head = bytes;
        return;
      }
      head = undefined;
      const rest = match.kind === "present" ? bytes.subarray(match.length) : bytes;
      if (rest.byteLength > 0) controller.enqueue(rest);
    },
    flush: (controller) => {
      if (head !== undefined && head.byteLength > 0) controller.enqueue(head);
    },
  });
};
