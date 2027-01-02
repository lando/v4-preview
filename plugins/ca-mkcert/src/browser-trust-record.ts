import { stat } from "node:fs/promises";
import { isErrnoCode } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import { AbsolutePath } from "@lando/sdk/schema";
import { defineTransitions } from "@lando/sdk/transitions";
import { DateTime, Effect, Schema } from "effect";
import type { NssDatabase } from "./nss-databases.ts";
import type { ReadableNssStore } from "./nss-store.ts";

const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const BrowserTrustAddition = Schema.Struct({
  directory: AbsolutePath,
  saltSha256: Schema.optionalKey(Sha256),
  rootSha256: Sha256,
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
  { identity: { saltSha256 } }: ReadableNssStore,
  rootSha256: string,
): BrowserTrustKey => ({
  // Snap advances its `current` link when it copies a profile to the next revision.
  directory: AbsolutePath.make(database.dir),
  ...(saltSha256 === undefined ? {} : { saltSha256 }),
  rootSha256,
});

export const sameBrowserTrustKey = (a: BrowserTrustKey, b: BrowserTrustKey): boolean =>
  a.directory === b.directory &&
  a.rootSha256 === b.rootSha256 &&
  (a.saltSha256 === undefined || b.saltSha256 === undefined || a.saltSha256 === b.saltSha256);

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
