import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { Effect } from "effect";

import {
  MKCERT_BIN,
  approveCaChanges,
  failure,
  makeCa,
  makeCaHarness,
  makeFakeMkcertRunner,
  makeFakeSession,
  okResult,
  patchHostArtifact,
} from "./_fixtures.ts";
import { makeFakeCertutil, writeNssFixture } from "./support/fake-certutil.ts";

const { rootA } = TEST_CERTIFICATES;
const apt = "/usr/bin/apt-get";

test.each([
  { paths: [apt, "/usr/bin/dnf"], database: true, tool: false, offered: true },
  { paths: [], database: true, tool: false, offered: false },
  { paths: [apt], database: false, tool: false, offered: false },
  { paths: [apt], database: true, tool: true, offered: false },
  { paths: [apt, "/etc/NIXOS"], database: true, tool: false, offered: false },
  { paths: [apt, "/run/ostree-booted"], database: true, tool: false, offered: false },
])("NSS package offer with $paths, database=$database, tool=$tool", async (row) => {
  const harness = await makeCaHarness();
  try {
    const bin = join(harness.root, "path");
    await mkdir(bin);
    await writeFile(join(bin, "apt-get"), "#!/bin/sh\n", { mode: 0o755 });
    if (row.tool) await writeFile(join(bin, "certutil"), "#!/bin/sh\n", { mode: 0o755 });
    if (row.database) {
      const nssdb = join(harness.root, ".pki", "nssdb");
      await mkdir(nssdb, { recursive: true });
      await writeFile(join(nssdb, "cert9.db"), "");
    }
    const { ca } = makeCa(harness, makeFakeMkcertRunner({ caRoot: harness.caRoot }), {
      env: { HOME: harness.root, PATH: bin },
      exists: (path) => row.paths.some((candidate) => candidate === path),
    });
    const proposals = await Effect.runPromise(ca.planHostChanges ?? Effect.succeed([]));
    if (row.offered) {
      expect(proposals.map(({ change }) => change)).toEqual([
        expect.objectContaining({
          id: "ca-mkcert:install-nss-certutil",
          persistent: true,
          undo: { _tag: "none", detail: expect.any(String) },
          steps: [
            expect.objectContaining({ privileged: true, argv: [apt, "update"] }),
            expect.objectContaining({
              privileged: true,
              argv: [apt, "install", "--yes", "--no-install-recommends", "libnss3-tools"],
            }),
          ],
        }),
      ]);
    } else {
      expect(proposals).toEqual([]);
    }
  } finally {
    await harness.cleanup();
  }
});

test.each([
  { trust: "C,,", offer: false },
  { trust: "p,,", offer: false },
  { trust: ",,", offer: false },
  { trust: undefined, offer: true },
])("an existing CA with browser trust $trust needs a certutil offer: $offer", async ({ trust, offer }) => {
  const harness = await makeCaHarness();
  try {
    const nssdb = join(harness.root, ".pki", "nssdb");
    await mkdir(harness.caRoot);
    await writeFile(join(harness.caRoot, "rootCA.pem"), rootA);
    writeNssFixture(nssdb, trust === undefined ? [] : [{ nickname: "local CA", trust, pem: rootA }]);
    const { ca } = makeCa(harness, makeFakeMkcertRunner({ caRoot: harness.caRoot }), {
      env: { HOME: harness.root, CAROOT: harness.caRoot, PATH: "" },
      exists: (path) => path === apt,
    });
    const proposals = await Effect.runPromise(ca.planHostChanges ?? Effect.succeed([]));
    expect(proposals.map(({ change }) => String(change.id))).toEqual(
      offer ? ["ca-mkcert:install-nss-certutil"] : [],
    );
  } finally {
    await harness.cleanup();
  }
});

test.each([0, 42])("setup handles NSS package exit %d before writing NSS", async (exitCode) => {
  const harness = await makeCaHarness();
  const restore = patchHostArtifact(MKCERT_BIN);
  try {
    const bin = join(harness.root, "path");
    const nssdb = join(harness.root, ".pki", "nssdb");
    await mkdir(bin);
    await mkdir(nssdb, { recursive: true });
    await writeFile(join(nssdb, "cert9.db"), "");
    await mkdir(harness.caRoot);
    await writeFile(join(harness.caRoot, "rootCA.pem"), rootA);
    const mkcert = makeFakeMkcertRunner({ caRoot: harness.caRoot });
    const certutil = makeFakeCertutil({ [nssdb]: [] }, { fallback: mkcert.service });
    const { ca } = makeCa(
      harness,
      { service: certutil.service, calls: mkcert.calls },
      {
        env: { HOME: harness.root, PATH: bin },
        exists: (path) => path === apt,
      },
    );
    const { session } = makeFakeSession(async ([, operation]) => {
      if (operation === "update") return okResult();
      if (exitCode !== 0) return { exitCode, stdout: "", stderr: "package installation failed" };
      await writeFile(join(bin, "certutil"), "#!/bin/sh\n", { mode: 0o755 });
      return okResult();
    });
    const hostChanges = await approveCaChanges(ca, session);
    const setup = ca.setup({ force: false, hostChanges });
    if (exitCode === 0) {
      const result = await Effect.runPromise(setup);
      expect(result.trustStores.find(({ id }) => id === "nss")).toMatchObject({
        state: "trusted",
        detail: "Restart Chrome or your Chromium-based browser to use it.",
        changed: true,
      });
      expect(certutil.entries(nssdb)).toEqual([expect.objectContaining({ pem: rootA, trust: "C,," })]);
    } else {
      expect(failure(await Effect.runPromiseExit(setup))).toMatchObject({
        _tag: "HostChangeFailedError",
        changeId: "ca-mkcert:install-nss-certutil",
        stepId: "install",
        exitCode,
      });
      expect(certutil.entries(nssdb)).toEqual([]);
    }
  } finally {
    restore();
    await harness.cleanup();
  }
});
