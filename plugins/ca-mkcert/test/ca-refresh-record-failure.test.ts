import { expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { StateStoreError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store";
import { Effect } from "effect";
import { openBrowserTrust } from "../src/browser-trust-record.ts";
import { MKCERT_BIN, makeCa, makeCaHarness, makeFakeMkcertRunner, patchHostArtifact } from "./_fixtures.ts";
import { browserTrustState, privateFileAccess } from "./support/browser-trust-state.ts";
import { makeFakeCertutil } from "./support/fake-certutil.ts";

const cases = ["corrupt", "newer format", "locked", "unwritable"] as const;
type Fault = (typeof cases)[number] | "busy";

const withFault = async (
  fault: Fault,
  run: (fixture: {
    readonly dir: string;
    readonly setup: ReturnType<typeof makeCa>["ca"]["setup"];
    readonly refresh: NonNullable<ReturnType<typeof makeCa>["ca"]["refreshTrust"]>;
    readonly imports: () => readonly string[];
    readonly receipt: () => Promise<string | undefined>;
  }) => Promise<void>,
) => {
  const harness = await makeCaHarness();
  const restore = patchHostArtifact(MKCERT_BIN);
  try {
    const home = join(harness.root, "home");
    const dir = join(home, ".pki", "nssdb");
    const bin = join(harness.root, "path");
    await mkdir(bin);
    const tool = join(bin, process.platform === "win32" ? "certutil.cmd" : "certutil");
    await writeFile(tool, "");
    await chmod(tool, 0o755);
    await mkdir(harness.caRoot);
    await writeFile(join(harness.caRoot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const mkcert = makeFakeMkcertRunner({ caRoot: harness.caRoot });
    const certutil = makeFakeCertutil({ [dir]: [] }, { fallback: mkcert.service });
    const store = browserTrustState(harness.root, makeStateStore({ privateFileAccess }));
    const { path } = await Effect.runPromise(openBrowserTrust(store));
    if (fault === "corrupt" || fault === "newer format") {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, fault === "corrupt" ? "{" : JSON.stringify({ version: 2, data: {} }));
    }
    const failure = new StateStoreError({
      reason: fault === "locked" || fault === "busy" ? "lock" : "io",
      operation: fault === "locked" || fault === "busy" ? "mutate" : "set",
      ...(fault === "busy" ? { lockFailure: "timeout" } : {}),
      path,
      remediation: "Restore write access to the fixture file.",
    });
    const stateStore: PluginStateStore = {
      ...store,
      open: (spec) =>
        store.open(spec).pipe(
          Effect.map((bucket) => ({
            ...bucket,
            mutate: (f) => {
              if (fault === "locked" || fault === "busy") return Effect.fail(failure);
              if (fault !== "unwritable") return bucket.mutate(f);
              return bucket.mutate((current) =>
                f(current).pipe(
                  Effect.flatMap((write) => (write._tag === "Commit" ? write.write : Effect.succeed(write))),
                  Effect.flatMap((write) =>
                    write._tag === "Set" ? Effect.fail(failure) : Effect.succeed(write),
                  ),
                ),
              );
            },
          })),
        ),
    };
    const { ca } = makeCa(
      harness,
      { service: certutil.service, calls: mkcert.calls },
      {
        env: { HOME: home, PATH: bin },
        hostTrustsPem: () => true,
        stateStore,
      },
    );
    if (ca.refreshTrust === undefined) throw new Error("Expected a Linux authority");
    await run({
      dir,
      setup: ca.setup,
      refresh: ca.refreshTrust,
      imports: () => certutil.entries(dir)?.map(({ pem }) => pem) ?? [],
      receipt: async () => {
        const file = Bun.file(path);
        return (await file.exists()) ? file.text() : undefined;
      },
    });
  } finally {
    restore();
    await harness.cleanup();
  }
};

test.each(cases)("setup trusts the browser even when its record is %s", async (fault) => {
  await withFault(fault, async ({ dir, setup, refresh, imports, receipt }) => {
    const priorReceipt = await receipt();
    const { trustStores } = await Effect.runPromise(setup({ force: false }));

    expect(trustStores.find(({ id }) => id === "nss")).toMatchObject({
      location: dir,
      state: "trusted",
      changed: true,
    });
    expect(imports()).toEqual([TEST_CERTIFICATES.rootA]);
    expect(await Effect.runPromise(refresh)).toEqual([]);
    expect(await receipt()).toBe(priorReceipt);
  });
});

test.each(["corrupt", "newer format", "locked"] as const)(
  "start leaves the database unmodified when its record is %s, then setup resolves the warning",
  async (fault) => {
    await withFault(fault, async ({ dir, setup, refresh, imports }) => {
      expect(await Effect.runPromise(refresh)).toMatchObject([
        { location: dir, state: "untrusted", changed: false, reason: "trust-record-failed" },
      ]);
      expect(imports()).toEqual([]);

      await Effect.runPromise(setup({ force: false }));
      expect(await Effect.runPromise(refresh)).toEqual([]);
    });
  },
);

test("start reports verified trust when it cannot save the record", async () => {
  await withFault("unwritable", async ({ dir, refresh, imports, receipt }) => {
    expect(await Effect.runPromise(refresh)).toMatchObject([
      { location: dir, state: "trusted", changed: true },
    ]);
    expect(imports()).toEqual([TEST_CERTIFICATES.rootA]);
    expect(await Effect.runPromise(refresh)).toEqual([]);
    expect(await receipt()).toBeUndefined();
  });
});

test("a busy browser trust record is skipped without a warning or import", async () => {
  await withFault("busy", async ({ refresh, imports }) => {
    expect(await Effect.runPromise(refresh)).toEqual([]);
    expect(imports()).toEqual([]);
  });
});
