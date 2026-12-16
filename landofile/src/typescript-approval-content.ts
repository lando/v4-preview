import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { ProcessRunner } from "@lando/sdk/services";
import { Context, Effect } from "effect";
import { discoveryFailure } from "./author-closure-error.ts";
import { authorVersion } from "./author-closure-observations.ts";
import { type AuthorClosure, DiscoveryRefusal, checkAuthorLimit } from "./author-closure-protocol.ts";
import { discoverAuthorClosure, verifyAuthorClosure } from "./author-dependency-closure.ts";
import type { LandofileSourceDigest } from "./source-file.ts";

interface SelectedTypeScriptSource {
  readonly filePath: string;
  readonly digest: LandofileSourceDigest;
}

type AuthorizeSelectedTypeScript = (
  appRoot: string,
  source: SelectedTypeScriptSource,
) => Effect.Effect<void, HostApprovalRequiredError>;

/** Invocation-owned project approval, independent of plugin and recipe module loading. */
export const AuthorizeProjectTypeScript = Context.Reference<AuthorizeSelectedTypeScript | undefined>(
  "@lando/landofile/AuthorizeProjectTypeScript",
  { defaultValue: () => undefined },
);

const readCoveredFiles = (closure: AuthorClosure) =>
  Effect.tryPromise({
    try: async () => {
      const files: Record<string, string> = Object.create(null);
      let size = 0;
      for (const { path, physical, kind, version } of closure.observations) {
        if (kind !== "file" || Object.hasOwn(files, physical)) continue;
        const file = await open(
          physical,
          constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
        );
        try {
          const before = await file.stat({ bigint: true });
          if (authorVersion(before) !== version) throw new DiscoveryRefusal({ reason: "changed", path });
          const length = Number(before.size);
          size += length;
          checkAuthorLimit("bytes per input", length, { path });
          checkAuthorLimit("bytes read", size, { path });
          const bytes = Buffer.alloc(length);
          let offset = 0;
          while (offset < length) {
            const { bytesRead } = await file.read(bytes, offset, length - offset, offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
          }
          if (offset !== length || authorVersion(await file.stat({ bigint: true })) !== version) {
            throw new DiscoveryRefusal({ reason: "changed", path });
          }
          files[physical] = sha256Hex(bytes);
        } finally {
          await file.close();
        }
      }
      return files;
    },
    catch: discoveryFailure,
  });

/** Collect literal source and resolution inputs without invoking the author module loader. */
export const prepareTypeScriptApprovalContent = Effect.fnUntraced(function* (
  appRoot: string,
  selected: readonly SelectedTypeScriptSource[],
  runner: typeof ProcessRunner.Service,
) {
  const canonicalRoot = yield* Effect.tryPromise({ try: () => realpath(appRoot), catch: discoveryFailure });
  const closure = yield* discoverAuthorClosure(
    { appRoot, tsLayers: selected.map(({ filePath }) => filePath), explicitExcludes: [], omittedLayers: [] },
    runner,
  );
  const files = yield* readCoveredFiles(closure);
  yield* verifyAuthorClosure(closure);
  const sources = yield* Effect.forEach(selected, ({ filePath, digest }) =>
    Effect.tryPromise({
      try: async () => {
        const physical = await realpath(filePath);
        if (files[physical] !== digest) throw new DiscoveryRefusal({ reason: "changed", path: filePath });
        return physical;
      },
      catch: discoveryFailure,
    }),
  );
  const digest = sha256Hex(
    canonicalJson(["lando-typescript-approval", 1, sources, files, closure.edges, closure.links]),
  );
  const verifyUnchanged = Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: async () => {
        if ((await realpath(appRoot)) !== canonicalRoot) {
          throw new DiscoveryRefusal({ reason: "changed", path: appRoot });
        }
        for (const [index, { filePath }] of selected.entries()) {
          if ((await realpath(filePath)) !== sources[index]) {
            throw new DiscoveryRefusal({ reason: "changed", path: filePath });
          }
        }
      },
      catch: discoveryFailure,
    });
    yield* verifyAuthorClosure(closure);
  });
  return { canonicalRoot, digest, verifyUnchanged };
});
