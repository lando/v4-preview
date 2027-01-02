import { X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath, type HostPlatform, type HostUninstallStep } from "@lando/sdk/schema";
import type { ProcessResult } from "@lando/sdk/services";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store";
import { DateTime, Effect } from "effect";

import { openBrowserTrust } from "../../src/browser-trust-record.ts";
import { makeLocalCaHostMaintainer } from "../../src/uninstall-trust.ts";
import { browserTrustState, privateFileAccess } from "./browser-trust-state.ts";

const pem = TEST_CERTIFICATES.rootA;
export const trusted = { pem, nickname: "mkcert development CA 4096", trust: "C,," };

const fixture = async (root: string) => {
  const home = join(root, "home");
  const caroot = join(root, "mkcert");
  const bin = join(root, "bin");
  await Promise.all([mkdir(home), mkdir(caroot), mkdir(bin)]);
  const rootFile = join(caroot, "rootCA.pem");
  const tool = join(bin, "certutil");
  await Promise.all([writeFile(rootFile, pem), writeFile(tool, "#!/bin/sh\n", { mode: 0o755 })]);
  const stateStore = browserTrustState(root, makeStateStore({ privateFileAccess }));
  const input = { platform: "linux" as HostPlatform, userDataRoot: root, stateStore, receipts: [] };
  const uninstall = makeLocalCaHostMaintainer({
    env: { HOME: home, CAROOT: caroot, PATH: bin },
    exists: (path) => path === "/usr/bin/apt-get",
  }).uninstall;
  if (uninstall === undefined) throw new Error("Expected an uninstall contribution");
  const bucket = await Effect.runPromise(openBrowserTrust(stateStore));
  return {
    root,
    home,
    rootFile,
    tool,
    bucket,
    plan: (platform = input.platform) => Effect.runPromise(uninstall.plan({ ...input, platform })),
    addRecords: (directories: readonly string[], saltSha256?: string) =>
      addRows(directories.map((directory) => ({ directory, root: pem, saltSha256 }))),
    addRows,
    execute: (step: HostUninstallStep, respond: (argv: readonly string[]) => ProcessResult) =>
      Effect.runPromise(
        uninstall.execute({
          ...input,
          step,
          run: {
            run: (id) =>
              Effect.sync(() => {
                const command = step.change?.steps.find((entry) => entry.id === id);
                if (command === undefined) throw new Error(`No command for ${id}`);
                return respond(command.argv);
              }),
          },
        }),
      ),
  };

  function addRows(
    rows: readonly {
      readonly directory: string;
      readonly root: string;
      readonly saltSha256?: string | undefined;
    }[],
  ) {
    return Effect.runPromise(
      bucket.set({
        additions: rows.map(({ directory, root, saltSha256 }) => ({
          directory: AbsolutePath.make(directory),
          ...(saltSha256 === undefined ? {} : { saltSha256 }),
          root: new X509Certificate(root).toString(),
          addedAt: DateTime.makeUnsafe("2026-11-26T00:00:00Z"),
        })),
      }),
    );
  }
};

export const withFixture = async (run: (data: Awaited<ReturnType<typeof fixture>>) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-uninstall-nss-"));
  try {
    await run(await fixture(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};
