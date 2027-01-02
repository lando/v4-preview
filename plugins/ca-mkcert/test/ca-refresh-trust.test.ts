import { expect, test } from "bun:test";
import { chmod, cp, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AbsolutePath } from "@lando/sdk/schema";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store";
import { Effect } from "effect";
import { openBrowserTrust } from "../src/browser-trust-record.ts";
import { MKCERT_BIN, makeCa, makeCaHarness, makeFakeMkcertRunner, patchHostArtifact } from "./_fixtures.ts";
import { browserTrustState, privateFileAccess } from "./support/browser-trust-state.ts";
import { type NssEntry, makeFakeCertutil, writeNssFixture } from "./support/fake-certutil.ts";

const { rootA, rootB } = TEST_CERTIFICATES;

const fixture = async (
  options: {
    readonly entries?: readonly NssEntry[];
    readonly writeTool?: boolean;
    readonly systemTrust?: boolean;
    readonly addError?: string;
    readonly withFallbackDatabase?: boolean;
    readonly snap?: boolean;
  } = {},
) => {
  const harness = await makeCaHarness();
  const restore = patchHostArtifact(MKCERT_BIN);
  const cleanup = async () => {
    restore();
    await harness.cleanup();
  };
  try {
    const home = join(harness.root, "home");
    const snap = join(home, "snap", "chromium");
    const dbPath = join(".pki", "nssdb");
    const dir = AbsolutePath.make(options.snap ? join(snap, "42", dbPath) : join(home, dbPath));
    const stable = options.snap ? AbsolutePath.make(join(snap, "current", dbPath)) : dir;
    const fallbackDir = AbsolutePath.make(join(home, ".local", "share", "pki", "nssdb"));
    const bin = join(harness.root, "path");
    const systemBundle = join(harness.root, "system.pem");
    const rootFile = join(harness.caRoot, "rootCA.pem");
    await mkdir(bin);
    if (options.writeTool !== false) {
      const tool = join(bin, process.platform === "win32" ? "certutil.cmd" : "certutil");
      await writeFile(tool, "");
      await chmod(tool, 0o755);
    } else {
      await writeFile(join(bin, process.platform === "win32" ? "apt.cmd" : "apt"), "", { mode: 0o755 });
    }
    await mkdir(harness.caRoot);
    await writeFile(rootFile, rootA);
    if (options.systemTrust !== false) await writeFile(systemBundle, rootA);
    const mkcert = makeFakeMkcertRunner({ caRoot: harness.caRoot });
    const certutil = makeFakeCertutil(
      { [dir]: options.entries ?? [], ...(options.withFallbackDatabase ? { [fallbackDir]: [] } : {}) },
      { fallback: mkcert.service, ...(options.addError === undefined ? {} : { addError: options.addError }) },
    );
    if (options.snap) {
      await symlink(
        join(snap, "42"),
        join(snap, "current"),
        process.platform === "win32" ? "junction" : "dir",
      );
    }
    const state = browserTrustState(harness.root, makeStateStore({ privateFileAccess }));
    let stateOpens = 0;
    const authority = () =>
      makeCa(
        harness,
        { service: certutil.service, calls: mkcert.calls },
        {
          env: { HOME: home, PATH: bin },
          linuxSystemBundles: [systemBundle],
          hostTrustsPem: () => options.systemTrust !== false,
          stateStore: {
            ...state,
            open: (spec) => {
              stateOpens += 1;
              return state.open(spec);
            },
          },
        },
      ).ca;
    const refresh = () => {
      const { refreshTrust } = authority();
      if (refreshTrust === undefined) throw new Error("Linux mkcert authority has no browser trust refresh");
      return Effect.runPromise(refreshTrust);
    };
    const setup = () => Effect.runPromise(authority().setup({ force: false }));
    return {
      dir,
      snap,
      stable,
      fallbackDir,
      rootFile,
      root: harness.root,
      setup,
      refresh,
      authority,
      certutil,
      cleanup,
      childRuns: () => mkcert.calls().length + certutil.calls().length,
      stateOpens: () => stateOpens,
      record: () => Effect.runPromise(openBrowserTrust(state).pipe(Effect.flatMap((bucket) => bucket.get))),
    };
  } catch (cause) {
    await cleanup();
    throw cause;
  }
};

test("a browser database first opened after setup is trusted once, with a subprocess-free warm refresh", async () => {
  const f = await fixture();
  try {
    const unopened = join(f.root, "unopened");
    await rename(f.dir, unopened);
    await f.setup();
    await rename(unopened, f.dir);

    expect(await f.refresh()).toMatchObject([{ id: "nss", state: "trusted", changed: true }]);
    const warm = { runs: f.childRuns(), stateOpens: f.stateOpens() };
    const ca = f.authority();
    expect((await Effect.runPromise(ca.root)).trusted).toBe(true);
    expect(await f.refresh()).toEqual([]);
    expect({ runs: f.childRuns(), stateOpens: f.stateOpens() }).toEqual(warm);
    expect(f.certutil.entries(f.dir)?.map(({ pem, trust }) => ({ pem, trust }))).toEqual([
      { pem: rootA, trust: "C,," },
    ]);
  } finally {
    await f.cleanup();
  }
});

test("start honors a removal from a database setup recorded; explicit setup adds it again", async () => {
  const f = await fixture();
  try {
    await f.setup();
    writeNssFixture(f.dir);

    expect(await f.refresh()).toEqual([]);
    expect(f.certutil.calls()).toHaveLength(1);
    expect((await f.setup()).trustStores.find(({ id }) => id === "nss")).toMatchObject({ changed: true });
    expect(f.certutil.calls()).toHaveLength(2);
  } finally {
    await f.cleanup();
  }
});

test.each([
  { change: "recreated database", recorded: 1 },
  { change: "new root", recorded: 2 },
] as const)("a $change does not inherit a removal decision", async ({ change, recorded }) => {
  const f = await fixture();
  try {
    await f.setup();
    if (change === "recreated database") {
      await rm(f.dir, { recursive: true });
      f.certutil.replaceEntries(f.dir);
    } else {
      f.certutil.replaceEntries(f.dir);
      await writeFile(f.rootFile, rootB);
    }

    expect(await f.refresh()).toMatchObject([{ state: "trusted", changed: true }]);
    expect(f.certutil.calls()).toHaveLength(2);
    expect((await f.record())?.additions).toHaveLength(recorded);
  } finally {
    await f.cleanup();
  }
});

test("a replaced cert9 file with the same database salt keeps the user's removal", async () => {
  const f = await fixture();
  try {
    await f.setup();
    f.certutil.replaceEntries(f.dir);
    const cert = join(f.dir, "cert9.db");
    await rename(cert, `${cert}.old`);
    await cp(`${cert}.old`, cert);

    expect(await f.refresh()).toEqual([]);
    expect(f.certutil.calls()).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});

test("setup repairs trust without claiming ownership of an existing certificate", async () => {
  const f = await fixture({
    entries: [{ nickname: "My CA", trust: "C,,", pem: rootA, trustRecord: "pkcs11" }],
  });
  try {
    expect((await f.setup()).trustStores.find(({ id }) => id === "nss")).toMatchObject({ changed: true });
    f.certutil.replaceEntries(f.dir);

    expect(await f.refresh()).toMatchObject([{ state: "trusted", changed: true }]);
  } finally {
    await f.cleanup();
  }
});

test.each(["system untrusted", "explicit distrust", "unreadable database"] as const)(
  "a %s leaves the browser alone without a refresh warning",
  async (scenario) => {
    const f = await fixture({
      systemTrust: scenario !== "system untrusted",
      entries: scenario === "explicit distrust" ? [{ nickname: "My CA", trust: "p,,", pem: rootA }] : [],
    });
    try {
      if (scenario === "unreadable database") await writeFile(join(f.dir, "key4.db"), "not SQLite");

      expect(await f.refresh()).toEqual([]);
      expect(f.childRuns()).toBe(0);
      expect(f.stateOpens()).toBe(0);
    } finally {
      await f.cleanup();
    }
  },
);

test.each([
  { writeTool: false, reason: "certutil-missing" },
  { writeTool: true, reason: "install-failed", addError: "Could not open the certificate store" },
] as const)("reports $reason only for a database that needs an import", async ({ reason, ...options }) => {
  const f = await fixture(options);
  try {
    const rows = await f.refresh();
    expect(rows).toMatchObject([{ id: "nss", changed: false, reason }]);
    if (reason === "certutil-missing")
      expect(rows[0]?.remediation).toContain("sudo apt install libnss3-tools");
    expect(f.certutil.entries(f.dir)).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("concurrent authorities serialize the import", async () => {
  const f = await fixture();
  try {
    const results = await Promise.all([f.refresh(), f.refresh()]);
    expect(results.flat()).toMatchObject([{ changed: true }]);
    expect(f.certutil.calls()).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});

test("a successful addition prunes records for removed browser directories", async () => {
  const f = await fixture({ withFallbackDatabase: true });
  try {
    await f.setup();
    expect((await f.record())?.additions.map(({ directory }) => directory)).toEqual([f.dir]);
    await rm(f.dir, { recursive: true });

    expect(await f.refresh()).toMatchObject([{ location: f.fallbackDir, changed: true }]);
    expect((await f.record())?.additions.map(({ directory }) => directory)).toEqual([f.fallbackDir]);
  } finally {
    await f.cleanup();
  }
});

test.each(["present", "removed"] as const)(
  "a Snap revision copy preserves a %s certificate",
  async (trust) => {
    const f = await fixture({ snap: true, withFallbackDatabase: true });
    try {
      // Keep the native fallback unopened until after setup has recorded the Snap path.
      const unopened = join(f.root, "unopened");
      await rename(f.fallbackDir, unopened);
      await f.setup();
      const original = await f.record();
      expect(original?.additions.map(({ directory }) => directory)).toEqual([f.stable]);
      if (trust === "removed") f.certutil.replaceEntries(f.dir);
      const next = join(f.snap, "43");
      const current = join(f.snap, "current");
      await cp(join(f.snap, "42"), next, { recursive: true });
      await rm(current);
      await symlink(next, current, process.platform === "win32" ? "junction" : "dir");
      await rm(join(f.snap, "42"), { recursive: true });
      const before = { runs: f.childRuns(), opens: f.stateOpens() };

      expect(await f.refresh()).toEqual([]);
      expect(f.childRuns()).toBe(before.runs);
      if (trust === "present") expect(f.stateOpens()).toBe(before.opens);
      expect(await f.record()).toEqual(original);

      await rename(unopened, f.fallbackDir);
      expect(await f.refresh()).toMatchObject([{ location: f.fallbackDir, changed: true }]);
      expect((await f.record())?.additions.map(({ directory }) => directory)).toEqual([
        f.stable,
        f.fallbackDir,
      ]);
    } finally {
      await f.cleanup();
    }
  },
);
