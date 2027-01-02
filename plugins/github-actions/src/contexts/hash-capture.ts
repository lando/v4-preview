import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, open, readlink, statfs } from "node:fs/promises";
import { orDieWithRole } from "@lando/sdk/command-result";
import { Effect } from "effect";
import { eventError } from "../events/errors.ts";
import type { LanguageSource } from "../language/errors.ts";
import { expressionDataFromUnknownSync } from "../language/expressions.ts";
import { type HashCatalogueInput, admitHashCatalogue, maxHashBytes, safeRelative } from "./hash-files.ts";

// Supplied by the host from its authorized inventory, never by an expression.
// Include the change timestamp so a reused inode or changed file invalidates the grant.
export const hashIdentity = ({ dev, ino, ctimeNs }: BigIntStats) => `${dev}:${ino}:${ctimeNs}`;
interface HashGrant extends Omit<HashCatalogueInput, "files"> {
  readonly rootIdentity: string;
  readonly files: readonly { readonly path: string; readonly identity: string }[];
}

const descriptor = (file: FileHandle) => `/proc/self/fd/${file.fd}`;
// Linux O_PATH pins an entry without opening a device or blocking on a FIFO.
const pin = 0x200000 | constants.O_NOFOLLOW;
const procSuperMagic = 0x9fa0;
const directory = pin | constants.O_DIRECTORY;

export const captureHashFiles = Effect.fn("Actions.captureHashFiles")(function* (
  input: HashGrant,
  source: LanguageSource,
) {
  const invalid = eventError("event-invalid", source);
  const io = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: () => invalid });
  const hold = (path: string, flags: number) =>
    Effect.acquireRelease(
      io(() => open(path, flags)),
      (file) => io(() => file.close()).pipe(orDieWithRole("cleanup")),
    );
  const grant = yield* Effect.try({
    try: () => {
      expressionDataFromUnknownSync(input, { limits: { valueNodes: 50000, valueBytes: 262144 } });
      if (
        process.platform !== "linux" ||
        input.authorization !== "explicit" ||
        typeof input.caseSensitive !== "boolean" ||
        !input.canonicalRoot.startsWith("/") ||
        !safeRelative(input.canonicalRoot.slice(1)) ||
        !Array.isArray(input.files) ||
        input.files.length > 10000
      )
        throw invalid;
      const paths = new Set<string>();
      const identities = new Set<string>();
      const files = input.files.map(({ path, identity }) => {
        if (
          typeof path !== "string" ||
          !safeRelative(path) ||
          path.split("/").length > 64 ||
          typeof identity !== "string"
        )
          throw invalid;
        const key = input.caseSensitive ? path : path.toLowerCase();
        if (paths.has(key) || identities.has(identity)) throw invalid;
        paths.add(key);
        identities.add(identity);
        return { path, identity };
      });
      return { ...input, files };
    },
    catch: () => invalid,
  });
  if ((yield* io(() => statfs("/proc/self/fd"))).type !== procSuperMagic) return yield* invalid;
  const check = Effect.fnUntraced(function* (handle: FileHandle, path: string, identity: string) {
    const stat = yield* io(() => handle.stat({ bigint: true }));
    if (hashIdentity(stat) !== identity || (yield* io(() => readlink(descriptor(handle)))) !== path)
      return yield* invalid;
    return stat;
  });
  const readEntry = Effect.fnUntraced(function* (
    root: FileHandle,
    entry: HashGrant["files"][number],
    remaining: number,
  ) {
    let parent = root;
    const parts = entry.path.split("/");
    const name = parts.pop();
    for (const component of parts) parent = yield* hold(`${descriptor(parent)}/${component}`, directory);
    const leaf = yield* hold(`${descriptor(parent)}/${name}`, pin);
    const path = `${grant.canonicalRoot}/${entry.path}`;
    const info = yield* check(leaf, path, entry.identity);
    if (!info.isFile() || info.nlink !== 1n) return yield* invalid;
    if (info.size > BigInt(remaining)) return yield* eventError("event-limit", source);
    const size = Number(info.size);
    const file = yield* hold(descriptor(leaf), constants.O_RDONLY | constants.O_NONBLOCK);
    yield* check(file, path, entry.identity);
    const hash = new Bun.CryptoHasher("sha256");
    const buffer = new Uint8Array(Math.min(size, 65536));
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = yield* io(() =>
        file.read(buffer, 0, Math.min(buffer.length, size - offset), offset),
      );
      if (!bytesRead) return yield* invalid;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    yield* check(file, path, entry.identity);
    return { ...entry, size, sha256: hash.digest("hex") };
  });
  const files: HashCatalogueInput["files"][number][] = [];
  let remaining = maxHashBytes;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const root = yield* hold(grant.canonicalRoot, directory);
      yield* check(root, grant.canonicalRoot, grant.rootIdentity);
      for (const entry of grant.files) {
        const file = yield* Effect.scoped(readEntry(root, entry, remaining));
        remaining -= file.size;
        files.push(file);
      }
      yield* check(root, grant.canonicalRoot, grant.rootIdentity);
    }),
  );
  const resolver = yield* admitHashCatalogue({ ...grant, files }, source);
  return Object.freeze({
    ...resolver,
    ioCapture: "captured" as const,
    toJSON: () => ({ ioCapture: "captured" }),
  });
});
