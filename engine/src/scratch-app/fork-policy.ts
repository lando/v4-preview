import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { ScratchAppError, isErrnoCode } from "@lando/sdk/errors";
import { ScratchForkPattern } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";

const maxBytes = 64 * 1024;
const policyName = ".lando/fork-ignore";

export const RuleOrigin = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("file"), file: Schema.String, line: Schema.Int }),
  Schema.Struct({ kind: Schema.Literal("flag"), index: Schema.Int }),
]);
type RuleOrigin = typeof RuleOrigin.Type;
export type ForkExcludeRule = { readonly pattern: string; readonly origin: RuleOrigin };
export const describeForkExclude = ({ pattern, origin }: ForkExcludeRule): string =>
  origin.kind === "file"
    ? `${origin.file} line ${origin.line} (${JSON.stringify(pattern)})`
    : `--exclude argument ${origin.index + 1} (${JSON.stringify(pattern)})`;

class ForkIgnoreError extends Schema.TaggedError<ForkIgnoreError>()("ForkIgnoreError", {
  message: Schema.String,
  file: Schema.String,
  line: Schema.UndefinedOr(Schema.Int),
  remediation: Schema.String,
}) {}

export class ScratchForkPolicyChanged extends Schema.TaggedError<ScratchForkPolicyChanged>()(
  "ScratchForkPolicyChanged",
  { message: Schema.String, file: Schema.String, remediation: Schema.String },
) {}

const lstatIfPresent = async (file: string) => {
  try {
    return await lstat(file, { bigint: true });
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw cause;
  }
};

const readPolicy = (file: string) =>
  Effect.tryPromise({
    try: async () => {
      const fail = (message: string) =>
        new ForkIgnoreError({
          message,
          file,
          line: undefined,
          remediation: `Correct ${file}, then retry the fork.`,
        });
      const dir = dirname(file);
      const parent = await lstatIfPresent(dir);
      if (parent === undefined) return undefined;
      if (!parent.isDirectory()) throw fail("Use a real .lando directory, not a link or another file type.");
      const entry = await lstatIfPresent(file);
      if (entry === undefined) return undefined;
      if (!entry.isFile()) throw fail(`Use a regular ${policyName} file, not a link or another file type.`);
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
      const handle = await open(file, flags);
      try {
        const before = await handle.stat({ bigint: true });
        const currentParent = await lstat(dir, { bigint: true });
        if (
          !before.isFile() ||
          entry.ino !== before.ino ||
          entry.dev !== before.dev ||
          !currentParent.isDirectory() ||
          currentParent.ino !== parent.ino ||
          currentParent.dev !== parent.dev
        )
          throw fail(`Keep ${policyName} and its directory in place while Lando reads the file.`);
        if (before.size > maxBytes) throw fail(`Limit ${policyName} to 64 KiB.`);
        const bytes = Buffer.alloc(maxBytes);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        const after = await handle.stat({ bigint: true });
        const finalEntry = await lstat(file, { bigint: true });
        const finalParent = await lstat(dir, { bigint: true });
        if (after.size > maxBytes) throw fail(`Limit ${policyName} to 64 KiB.`);
        if (
          after.ctimeNs !== before.ctimeNs ||
          after.size !== BigInt(offset) ||
          !finalEntry.isFile() ||
          finalEntry.ino !== after.ino ||
          finalEntry.dev !== after.dev ||
          !finalParent.isDirectory() ||
          finalParent.ino !== parent.ino ||
          finalParent.dev !== parent.dev
        )
          throw fail(`Finish editing ${policyName} before running the fork.`);
        return bytes.subarray(0, offset);
      } finally {
        await handle.close();
      }
    },
    catch: (cause) =>
      cause instanceof ForkIgnoreError
        ? cause
        : new ForkIgnoreError({
            message: "The file cannot be read.",
            file,
            line: undefined,
            remediation: `Make ${policyName} readable, then retry the fork.`,
          }),
  });

const decodePattern = Schema.decodeUnknownResult(ScratchForkPattern);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const parseRules = Effect.fnUntraced(function* (file: string, bytes: Buffer) {
  const rules: ForkExcludeRule[] = [];
  let start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  for (let line = 1; start < bytes.length; line++) {
    const invalid = (message: string) =>
      new ForkIgnoreError({
        message,
        file,
        line,
        remediation: `Correct ${file} line ${line}, then retry the fork.`,
      });
    if (line > 256) return yield* invalid(`Limit ${policyName} to 256 lines.`);
    const newline = bytes.indexOf(10, start);
    const end = newline < 0 ? bytes.length : newline - (bytes[newline - 1] === 13 ? 1 : 0);
    const raw = bytes.subarray(start, end);
    start = newline < 0 ? bytes.length : newline + 1;
    if (raw.length > 512) return yield* invalid("Limit each line to 512 UTF-8 bytes.");
    if (raw.includes(13)) return yield* invalid("Use LF or CRLF line endings.");
    const pattern = yield* Effect.try({
      try: () => decoder.decode(raw),
      catch: () => invalid(`Save ${policyName} as UTF-8.`),
    });
    if (pattern.startsWith("#") || pattern.trim() === "") continue;
    const decoded = decodePattern(pattern);
    if (Result.isFailure(decoded)) return yield* invalid(decoded.failure.message);
    if (rules.length === 128) return yield* invalid(`Limit ${policyName} to 128 exclusion rules.`);
    rules.push({ pattern: decoded.success, origin: { kind: "file", file, line } });
  }
  return rules;
});

export type ForkPolicy = {
  readonly bytes: Buffer | undefined;
  readonly rules: readonly ForkExcludeRule[];
};

export const admitScratchForkPolicy = Effect.fnUntraced(
  function* (root: string): Effect.fn.Return<ForkPolicy, ForkIgnoreError> {
    const file = join(root, policyName);
    const bytes = yield* readPolicy(file);
    return { bytes, rules: bytes === undefined ? [] : yield* parseRules(file, bytes) };
  },
  mapFailures((cause) => {
    const location = cause.line === undefined ? cause.file : `${cause.file} line ${cause.line}`;
    return new ScratchAppError({
      operation: "acquire",
      message: `${location}: ${cause.message}`,
      remediation: cause.remediation,
      cause,
    });
  }),
);

export const verifyScratchForkPolicy = Effect.fnUntraced(function* (root: string, applied: ForkPolicy) {
  const file = join(root, policyName);
  const remediation = `Finish editing ${policyName}, then retry the fork.`;
  const changed = () =>
    new ScratchAppError({
      operation: "materialize",
      message: `${file} changed or could not be read during the copy.`,
      remediation,
      cause: new ScratchForkPolicyChanged({
        file,
        message: "The file differs from the one read before the copy.",
        remediation,
      }),
    });
  const current = yield* readPolicy(file).pipe(mapFailures(changed));
  const expected = applied.bytes;
  const same =
    current === undefined || expected === undefined ? current === expected : current.equals(expected);
  if (!same) return yield* changed();
});
