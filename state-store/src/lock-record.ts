import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { Option, Schema } from "effect";
import { LOCK_HOLDER_LABEL_MAX } from "./lock-holder.ts";
import { checkSentinel } from "./native-lock.ts";

const ADVISORY_LOCK_READ_BUFFER_BYTES = 4096;
/** `peekAdvisoryLockRecord` rejects a full 4096-byte read as potentially truncated. */
export const MAX_ADVISORY_LOCK_RECORD_BYTES = ADVISORY_LOCK_READ_BUFFER_BYTES - 1;
const MAX_RESOURCE_LENGTH = 512;

const LockRecord = Schema.Struct({
  pid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
  token: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  createdAt: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  resource: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_RESOURCE_LENGTH))),
  command: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(LOCK_HOLDER_LABEL_MAX))),
  app: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(LOCK_HOLDER_LABEL_MAX))),
});
export type AdvisoryLockRecord = typeof LockRecord.Type;
const parseRecord = Schema.decodeUnknownOption(Schema.fromJsonString(LockRecord), {
  onExcessProperty: "error",
});

/** Slice `text` to at most `maxUnits` UTF-16 code units without leaving a lone leading surrogate. */
const sliceCodeUnitsSafe = (text: string, maxUnits: number): string => {
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
};

const serializeRecord = (record: AdvisoryLockRecord): Buffer => Buffer.from(JSON.stringify(record), "utf8");

/**
 * Encode an advisory lock holder record so it always fits strictly below the
 * 4,096-byte reader buffer, even when fields hold multi-byte UTF-8 or escaped
 * control characters.
 */
export const encodeAdvisoryLockRecord = (input: AdvisoryLockRecord): Buffer => {
  let resource =
    input.resource === undefined ? undefined : sliceCodeUnitsSafe(input.resource, MAX_RESOURCE_LENGTH);
  let command =
    input.command === undefined ? undefined : sliceCodeUnitsSafe(input.command, LOCK_HOLDER_LABEL_MAX);
  let app = input.app === undefined ? undefined : sliceCodeUnitsSafe(input.app, LOCK_HOLDER_LABEL_MAX);

  const build = (): AdvisoryLockRecord => ({
    token: input.token,
    pid: input.pid,
    createdAt: input.createdAt,
    ...(resource === undefined ? {} : { resource }),
    ...(command === undefined ? {} : { command }),
    ...(app === undefined ? {} : { app }),
  });

  let bytes = serializeRecord(build());
  if (bytes.length <= MAX_ADVISORY_LOCK_RECORD_BYTES) return bytes;

  const shrinkField = (current: string | undefined, assign: (next: string | undefined) => void): Buffer => {
    if (current === undefined) return bytes;
    // Try keeping as much of this field as fits; drop it only if even "" doesn't fit.
    assign("");
    const emptyBytes = serializeRecord(build());
    if (emptyBytes.length > MAX_ADVISORY_LOCK_RECORD_BYTES) {
      assign(undefined);
      bytes = serializeRecord(build());
      return bytes;
    }
    let lo = 0;
    let hi = current.length;
    let best = emptyBytes;
    let bestText = "";
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const candidate = sliceCodeUnitsSafe(current, mid);
      assign(candidate);
      const encoded = serializeRecord(build());
      if (encoded.length <= MAX_ADVISORY_LOCK_RECORD_BYTES) {
        best = encoded;
        bestText = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    assign(bestText.length > 0 ? bestText : undefined);
    bytes = bestText.length > 0 ? best : serializeRecord(build());
    return bytes;
  };

  bytes = shrinkField(app, (next) => {
    app = next;
  });
  if (bytes.length <= MAX_ADVISORY_LOCK_RECORD_BYTES) return bytes;
  bytes = shrinkField(command, (next) => {
    command = next;
  });
  if (bytes.length <= MAX_ADVISORY_LOCK_RECORD_BYTES) return bytes;
  bytes = shrinkField(resource, (next) => {
    resource = next;
  });
  return bytes;
};

export const peekAdvisoryLockRecord = (path: string): AdvisoryLockRecord | null => {
  try {
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!checkSentinel(fstatSync(fd))) return null;
      const bytes = Buffer.alloc(ADVISORY_LOCK_READ_BUFFER_BYTES);
      const count = readSync(fd, bytes, 0, bytes.length, 0);
      return count === bytes.length ? null : Option.getOrNull(parseRecord(bytes.toString("utf8", 0, count)));
    } finally {
      closeSync(fd);
    }
  } catch (cause) {
    if (cause instanceof Error) return null;
    throw cause;
  }
};
