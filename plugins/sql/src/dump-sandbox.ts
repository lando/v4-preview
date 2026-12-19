/**
 * MariaDB 10.11.8+ / 11.4.2+ `mariadb-dump` prepends this sandbox directive (CVE-2024-21096).
 * The MySQL client treats `\-` as an unknown command, so mysql-family imports strip the line.
 * Matching is byte-for-byte on the ASCII directive plus LF or CRLF; no TextDecoder round-trip.
 */

/** Longest sandbox prefix: ASCII directive, optional space, and CRLF. */
export const MARIADB_SANDBOX_PREFIX_BYTES = 41;

const MARIADB_SANDBOX_DIRECTIVE = Uint8Array.of(
  0x2f,
  0x2a,
  0x21,
  0x39,
  0x39,
  0x39,
  0x39,
  0x39,
  0x39,
  0x5c,
  0x2d,
  0x20,
  0x65,
  0x6e,
  0x61,
  0x62,
  0x6c,
  0x65,
  0x20,
  0x74,
  0x68,
  0x65,
  0x20,
  0x73,
  0x61,
  0x6e,
  0x64,
  0x62,
  0x6f,
  0x78,
  0x20,
  0x6d,
  0x6f,
  0x64,
  0x65,
  0x20,
  0x2a,
  0x2f,
);
const LF = 0x0a;
const CR = 0x0d;

const concatBytes = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  const output = new Uint8Array(left.byteLength + right.byteLength);
  output.set(left);
  output.set(right, left.byteLength);
  return output;
};

type MariadbSandboxDecision =
  | { readonly kind: "pending" }
  | { readonly kind: "keep" }
  | { readonly kind: "strip"; readonly skip: number };

export const mariadbSandboxDirectiveDecision = (bytes: Uint8Array): MariadbSandboxDecision => {
  const limit = Math.min(bytes.byteLength, MARIADB_SANDBOX_DIRECTIVE.byteLength);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] !== MARIADB_SANDBOX_DIRECTIVE[i]) return { kind: "keep" };
  }
  if (bytes.byteLength <= MARIADB_SANDBOX_DIRECTIVE.byteLength) return { kind: "pending" };
  let offset = MARIADB_SANDBOX_DIRECTIVE.byteLength;
  // mariadb-dump writes a space before the newline: `*/ \n`.
  if (bytes[offset] === 0x20) {
    offset += 1;
    if (bytes.byteLength === offset) return { kind: "pending" };
  }
  const after = bytes[offset];
  if (after === LF) return { kind: "strip", skip: offset + 1 };
  if (after === CR) {
    if (bytes.byteLength === offset + 1) return { kind: "pending" };
    if (bytes[offset + 1] === LF) return { kind: "strip", skip: offset + 2 };
    return { kind: "keep" };
  }
  return { kind: "keep" };
};

/** Drops a leading MariaDB sandbox directive; non-matching bytes pass through unchanged. */
export const stripMariadbSandboxDirectiveTransform = (): TransformStream<Uint8Array, Uint8Array> => {
  let pending: Uint8Array = new Uint8Array();
  let settled = false;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform: (chunk, controller) => {
      if (settled) {
        controller.enqueue(chunk);
        return;
      }
      const need = MARIADB_SANDBOX_PREFIX_BYTES - pending.byteLength;
      if (chunk.byteLength <= need) {
        pending = concatBytes(pending, chunk);
        const decision = mariadbSandboxDirectiveDecision(pending);
        if (decision.kind === "pending") return;
        if (decision.kind === "strip") {
          const rest = pending.subarray(decision.skip);
          if (rest.byteLength > 0) controller.enqueue(rest);
        } else {
          controller.enqueue(pending);
        }
        pending = new Uint8Array();
        settled = true;
        return;
      }
      const prefix =
        pending.byteLength === 0
          ? chunk.subarray(0, MARIADB_SANDBOX_PREFIX_BYTES)
          : concatBytes(pending, chunk.subarray(0, need));
      const decision = mariadbSandboxDirectiveDecision(prefix);
      if (decision.kind === "strip") {
        if (pending.byteLength === 0) {
          const rest = chunk.subarray(decision.skip);
          if (rest.byteLength > 0) controller.enqueue(rest);
        } else {
          const after = prefix.subarray(decision.skip);
          if (after.byteLength > 0) controller.enqueue(after);
          const rest = chunk.subarray(need);
          if (rest.byteLength > 0) controller.enqueue(rest);
        }
      } else if (pending.byteLength === 0) {
        controller.enqueue(chunk);
      } else {
        controller.enqueue(pending);
        controller.enqueue(chunk);
      }
      pending = new Uint8Array();
      settled = true;
    },
    flush: (controller) => {
      if (pending.byteLength > 0) controller.enqueue(pending);
    },
  });
};
