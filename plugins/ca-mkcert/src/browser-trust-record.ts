import { lstatSync, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import { AbsolutePath } from "@lando/sdk/schema";
import { defineTransitions } from "@lando/sdk/transitions";
import { DateTime, Effect, Schema } from "effect";
import type { NssDatabase } from "./nss-databases.ts";

const BrowserTrustAddition = Schema.Struct({
  directory: AbsolutePath,
  cert9Identity: Schema.String.check(Schema.isPattern(/^\d+:\d+$/u)),
  rootSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  addedAt: Schema.DateTimeUtcFromString,
});
export const BrowserTrustRecord = Schema.Struct({ additions: Schema.Array(BrowserTrustAddition) });
export type BrowserTrustRecord = typeof BrowserTrustRecord.Type;
export const BROWSER_TRUST_RECORD_VERSION = 1;

export const browserTrustTransitions = defineTransitions<"absent" | "present">()({
  recordAddition: { from: ["absent"], to: "present", settledIn: ["present"] },
  pruneMissingDirectory: { from: ["present"], to: "absent" },
});

export const openBrowserTrust = (stateStore: PluginStateStore) =>
  stateStore.open({
    key: "browser-trust.json",
    schema: BrowserTrustRecord,
    version: BROWSER_TRUST_RECORD_VERSION,
    lock: "advisory",
    mode: 0o600,
    // A corrupt receipt could describe a deliberate removal. Never treat it as empty.
    onCorrupt: "fail",
    onVersionMismatch: "fail",
  });

type BrowserTrustKey = Omit<typeof BrowserTrustAddition.Type, "addedAt">;

export const browserTrustKey = (
  database: NssDatabase,
  cert9: string,
  rootSha256: string,
): BrowserTrustKey | undefined => {
  try {
    const realDirectory = realpathSync(database.dir);
    if (!database.allowed(realDirectory) || realpathSync(join(database.dir, "cert9.db")) !== cert9) {
      return undefined;
    }
    const file = lstatSync(cert9, { bigint: true });
    if (!file.isFile()) return undefined;
    // Snap advances its `current` link when it copies a profile to the next revision.
    return {
      directory: AbsolutePath.make(database.dir),
      cert9Identity: `${file.dev}:${file.ino}`,
      rootSha256,
    };
  } catch (cause) {
    if (cause instanceof Error) return undefined;
    throw cause;
  }
};

export const sameBrowserTrustKey = (a: BrowserTrustKey, b: BrowserTrustKey): boolean =>
  a.directory === b.directory && a.cert9Identity === b.cert9Identity && a.rootSha256 === b.rootSha256;

export const recordBrowserTrustAddition = Effect.fnUntraced(function* (
  current: BrowserTrustRecord | null,
  key: BrowserTrustKey,
) {
  const additions = current?.additions ?? [];
  const found = additions.some((entry) => sameBrowserTrustKey(entry, key));
  if (browserTrustTransitions.step("recordAddition", found ? "present" : "absent")._tag !== "Advance") {
    return undefined;
  }
  const retained = yield* Effect.promise(async () => {
    const gone = await Promise.all(
      additions.map(({ directory }) =>
        stat(directory).then(
          (status) => !status.isDirectory(),
          (cause: unknown) => isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR"),
        ),
      ),
    );
    return additions.filter(
      (_, index) =>
        !gone[index] || browserTrustTransitions.step("pruneMissingDirectory", "present")._tag !== "Advance",
    );
  });
  return { additions: [...retained, { ...key, addedAt: yield* DateTime.now }] };
});
