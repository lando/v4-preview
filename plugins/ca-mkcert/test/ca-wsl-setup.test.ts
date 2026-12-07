import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeHostChangeApplier } from "@lando/engine/host-changes/apply";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { Effect } from "effect";

import {
  MKCERT_BIN,
  failure,
  makeCa,
  makeCaHarness,
  makeFakeMkcertRunner,
  okResult,
  patchHostArtifact,
} from "./_fixtures.ts";

test.each([
  { exitCode: 1, outcome: "skipped" },
  { exitCode: 0, outcome: "setup fails" },
])("WSL import exit $exitCode with an unchanged Windows store: $outcome", async ({ exitCode }) => {
  const harness = await makeCaHarness();
  const restore = patchHostArtifact(MKCERT_BIN);
  try {
    const bin = join(harness.root, "path");
    const temp = join(harness.root, "windows-temp");
    const interop = join(harness.root, "WSLInterop");
    await mkdir(bin);
    await mkdir(temp);
    await mkdir(harness.caRoot);
    await writeFile(interop, "enabled\n");
    await writeFile(join(harness.caRoot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    for (const tool of ["certutil.exe", "powershell.exe", "cmd.exe"]) {
      await writeFile(join(bin, tool), "", { mode: 0o755 });
    }
    const mkcert = makeFakeMkcertRunner({ caRoot: harness.caRoot });
    const runner = {
      ...mkcert.service,
      run: (input: Parameters<typeof mkcert.service.run>[0]) => {
        if (input.cmd.endsWith("powershell.exe")) {
          return Effect.succeed(
            input.args.includes("-Thumbprint") ? okResult("missing\n") : okResult("desktop\n"),
          );
        }
        if (input.cmd.endsWith("cmd.exe")) return Effect.succeed(okResult("C:\\Windows Temp\r\n"));
        if (input.cmd === "wslpath") {
          return Effect.succeed(okResult(input.args.includes("-u") ? `${temp}\n` : "C:\\rootCA.pem\n"));
        }
        if (!input.cmd.endsWith("certutil.exe")) return mkcert.service.run(input);
        return input.args.includes("-addstore")
          ? Effect.succeed({ exitCode, stdout: "", stderr: exitCode === 0 ? "" : "Cancelled by user" })
          : Effect.succeed({ exitCode: 17, stdout: "", stderr: "NTE_NOT_FOUND" });
      },
    };
    const { ca } = makeCa(
      harness,
      { service: runner, calls: mkcert.calls },
      {
        env: { CAROOT: harness.caRoot, HOME: harness.root, PATH: bin },
        windowsTrustPaths: {
          interop: [interop],
          certutil: join(bin, "certutil.exe"),
          powershell: join(bin, "powershell.exe"),
        },
      },
    );
    const proposals = await Effect.runPromise(ca.planHostChanges ?? Effect.succeed([]));
    expect(proposals.map(({ change }) => String(change.id))).toEqual(["ca-mkcert:trust-windows-user-store"]);
    const { applier, outcomes } = makeHostChangeApplier({
      proposals,
      runner,
      approved: new Set(proposals.map(({ change }) => change.id)),
      redact: (value) => value,
    });
    const setup = ca.setup({ force: false, hostChanges: applier });
    if (exitCode === 0) {
      expect(failure(await Effect.runPromiseExit(setup))).toMatchObject({
        _tag: "HostChangeFailedError",
        changeId: "ca-mkcert:trust-windows-user-store",
      });
    } else {
      expect((await Effect.runPromise(setup)).trustStores.find(({ id }) => id === "windows")).toMatchObject({
        state: "untrusted",
        reason: "missing",
        changed: false,
        remediation: expect.stringContaining("certutil -user -addstore Root"),
      });
      expect(outcomes().map(({ id, outcome }) => ({ id: String(id), outcome }))).toEqual([
        { id: "ca-mkcert:trust-windows-user-store", outcome: "skipped" },
      ]);
    }
  } finally {
    restore();
    await harness.cleanup();
  }
});
