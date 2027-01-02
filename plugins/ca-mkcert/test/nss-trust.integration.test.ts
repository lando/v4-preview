import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessResult } from "@lando/sdk/services";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { Effect } from "effect";

import { openBrowserTrust } from "../src/browser-trust-record.ts";
import { makeNssTrust } from "../src/nss-trust.ts";
import { makeLocalCaHostMaintainer } from "../src/uninstall-trust.ts";
import { browserTrustState } from "./support/browser-trust-state.ts";
import { type NssContainerExec as Exec, containerWriter } from "./support/nss-container-writer.ts";

const socket = process.env.LANDO_TEST_DOCKER_SOCKET;
const docker = (args: readonly string[]): Promise<ProcessResult> => {
  const child = Bun.spawn(
    ["docker", ...(socket === undefined ? [] : ["--host", `unix://${socket}`]), ...args],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return Promise.all([child.exited, child.stdout.text(), child.stderr.text()]).then(
    ([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }),
  );
};

const checked = async (result: Promise<ProcessResult>): Promise<string> => {
  const { exitCode, stdout, stderr } = await result;
  if (exitCode !== 0) throw new Error(`Docker command exited ${exitCode}: ${stderr}\n${stdout}`);
  return stdout;
};

const ROOT = TEST_CERTIFICATES.rootA;
const LABEL = "independent oracle";
const QUOTED_LABEL = "Owner's dev CA";
const CASES = [
  { name: "trusted", legacy: "C,,", listed: "C,,", state: "trusted", reason: undefined },
  { name: "distrusted", legacy: "p,,", listed: "p,,", state: "untrusted", reason: "not-trusted-for-tls" },
  { name: "no-trust", legacy: ",,", listed: ",,", state: "untrusted", reason: "not-trusted-for-tls" },
  { name: "absent", listed: undefined, state: "untrusted", reason: "missing" },
  { name: "both", modern: "C,,", legacy: "C,,", listed: "C,,", state: "trusted", reason: undefined },
  { name: "modern-only", modern: "C,,", listed: "C,,", state: "unknown", reason: "older-browsers" },
  {
    name: "modern-with-legacy-no-opinion",
    modern: "C,,",
    legacy: ",C,",
    listed: "C,,",
    state: "unknown",
    reason: "older-browsers",
  },
  {
    name: "unsigned-legacy",
    legacy: "C,,",
    unsigned: true,
    listed: ",,",
    state: "untrusted",
    reason: "missing-trust-signature",
  },
  {
    name: "unsigned-modern",
    modern: "C,,",
    unsigned: true,
    listed: ",,",
    state: "untrusted",
    reason: "not-trusted-for-tls",
  },
  { name: "primary-password", password: true, listed: undefined, state: "untrusted", reason: "missing" },
] as const;

const removePrintedEntry = async (exec: Exec, home: string, caroot: string) => {
  const maintainer = makeLocalCaHostMaintainer({ env: { HOME: home, CAROOT: caroot, PATH: "" } });
  const plan = await Effect.runPromise(
    maintainer.uninstall?.plan({ platform: "linux", userDataRoot: caroot, receipts: [] }) ??
      Effect.die("no uninstall"),
  );
  const command = plan
    .flatMap(({ detail }) => detail?.split("`") ?? [])
    .find((part) => part.includes("certutil -D"));
  if (command === undefined) throw new Error("No removal command was printed for the NSS fixture");
  // Run it as the user would, without this suite's trust record override.
  await checked(exec(["env", "-u", "NSS_TRUST_TYPE", "sh", "-ec", command]));
};

test.skipIf(socket === undefined || process.platform !== "linux")(
  "reads and repairs real NSS stores across Debian 12, Ubuntu 24.04 and Ubuntu 26.04",
  async () => {
    if (socket === undefined || !existsSync(socket))
      throw new Error("An answering Docker socket is required");
    const root = await mkdtemp(join(tmpdir(), "lando-nss-live-"));
    try {
      const pem = join(root, "rootCA.pem");
      const leaf = join(root, "leaf.pem");
      const passwordFile = join(root, "test-password");
      await writeFile(pem, ROOT);
      await writeFile(leaf, TEST_CERTIFICATES.contract.certificate);
      await writeFile(passwordFile, "fixture-password\n");
      const bin = join(root, "bin");
      await mkdir(bin);
      await writeFile(join(bin, "certutil"), "#!/bin/sh\n", { mode: 0o755 });
      const uid = process.getuid?.() ?? 0;
      const gid = process.getgid?.() ?? 0;
      const shared = join(root, "shared");
      for (const image of ["ubuntu:26.04", "debian:12", "ubuntu:24.04"]) {
        const name = `lando-nss-${crypto.randomUUID()}`;
        await checked(
          docker(["run", "--rm", "-d", "--name", name, "-v", `${root}:${root}`, image, "sleep", "infinity"]),
        );
        try {
          await checked(
            docker([
              "exec",
              "-e",
              "DEBIAN_FRONTEND=noninteractive",
              name,
              "sh",
              "-ec",
              "apt-get -qq update && apt-get -qq install -y --no-install-recommends libnss3-tools",
            ]),
          );
          const exec: Exec = (args) =>
            docker(["exec", "--user", `${uid}:${gid}`, "-e", "NSS_TRUST_TYPE=NSS", name, ...args]);
          const tty: Exec = (args) =>
            docker(["exec", "-t", "--user", `${uid}:${gid}`, "-e", "NSS_TRUST_TYPE=NSS", name, ...args]);
          const list = (dir: string) => checked(exec(["certutil", "-L", "-d", `sql:${dir}`]));
          const trustFor = (home: string, path = "", stateStore = browserTrustState(home)) =>
            makeNssTrust({
              processRunner: containerWriter(tty, root),
              stateStore,
              env: { HOME: home, PATH: path },
              platform: "linux",
            });
          const install = async (home: string, trust = trustFor(home, bin)) => {
            const before = await Effect.runPromise(trust.inspect(ROOT));
            return Effect.runPromise(trust.install(root, ROOT, before));
          };
          for (const entry of CASES) {
            if ("modern" in entry && image !== "ubuntu:26.04") continue;
            const home = join(root, `${image.replace(":", "-")}-${entry.name}`);
            const dir = join(home, ".pki", "nssdb");
            const label = entry.name === "trusted" && image === "ubuntu:26.04" ? QUOTED_LABEL : LABEL;
            await mkdir(dir, { recursive: true });
            await checked(
              exec([
                "certutil",
                "-N",
                "-d",
                `sql:${dir}`,
                ...("password" in entry ? ["-f", passwordFile] : ["--empty-password"]),
              ]),
            );
            if ("modern" in entry) {
              await checked(
                exec([
                  "env",
                  "-u",
                  "NSS_TRUST_TYPE",
                  "certutil",
                  "-A",
                  "-d",
                  `sql:${dir}`,
                  "-n",
                  label,
                  "-t",
                  entry.modern,
                  "-i",
                  pem,
                ]),
              );
            }
            if ("legacy" in entry) {
              await checked(
                exec(["certutil", "-A", "-d", `sql:${dir}`, "-n", label, "-t", entry.legacy, "-i", pem]),
              );
            }
            if ("unsigned" in entry) {
              using key = new Database(join(dir, "key4.db"));
              key.run("DELETE FROM metaData WHERE id LIKE 'sig_cert_%'");
            }
            const listed = (await list(dir))
              .split("\n")
              .find((line) => line.startsWith(label))
              ?.trim()
              .split(/\s+/u)
              .at(-1);
            expect(listed, `${image}: ${entry.name}`).toBe(entry.listed);
            const [row] = await Effect.runPromise(trustFor(home).inspect(ROOT));
            expect([row?.status.state, row?.status.reason], `${image}: ${entry.name}`).toEqual([
              entry.state,
              entry.reason,
            ]);
            if (entry.name === "absent") {
              const state = browserTrustState(home);
              const trust = trustFor(home, bin, state);
              const [after] = await install(home, trust);
              expect(after).toMatchObject({ changed: true, status: { state: "trusted" } });
              {
                using key = new Database(join(dir, "key4.db"), { readonly: true });
                const password = key
                  .query<{ item1: Uint8Array }, []>("SELECT item1 FROM metaData WHERE id = 'password'")
                  .get();
                if (password === null) throw new Error("NSS did not create the password metadata");
                const receipt = await Effect.runPromise(
                  openBrowserTrust(state).pipe(Effect.flatMap((bucket) => bucket.get)),
                );
                expect(receipt?.additions[0]?.saltSha256).toBe(
                  createHash("sha256").update(password.item1).digest("hex"),
                );
              }
              const old = join(home, "old-db");
              await rename(dir, old);
              await cp(old, dir, { recursive: true });
              const nickname = "mkcert development CA 4096";
              await checked(exec(["certutil", "-D", "-d", `sql:${dir}`, "-n", nickname]));

              expect(await Effect.runPromise(trust.refresh({ caroot: root, root: ROOT }))).toEqual([]);
              expect(await list(dir)).not.toContain(nickname);
            }
            if (entry.name === "primary-password") {
              const [after] = await install(home);
              expect(after?.status).toMatchObject({
                reason: "install-failed",
                detail: expect.stringContaining("primary password"),
                remediation: expect.stringContaining(pem),
              });
              expect(await list(dir)).not.toContain("mkcert development CA");
              const [again] = await Effect.runPromise(trustFor(home).inspect(ROOT));
              expect(again?.status.reason).toBe("missing");
            }
            if (
              entry.name === "modern-only" ||
              entry.name === "modern-with-legacy-no-opinion" ||
              entry.name === "unsigned-legacy"
            ) {
              const [after] = await install(home);
              expect(after).toMatchObject({ changed: true, status: { state: "trusted" } });
              expect(await list(dir)).toMatch(/independent oracle\s+C,,/u);
            }
            if (label === QUOTED_LABEL) {
              await removePrintedEntry(exec, home, root);
              expect(await list(dir)).not.toContain(QUOTED_LABEL);
            }
            if (entry.name === "both" || entry.name === "modern-only") {
              // `certutil -L` stops listing the CA even while a leftover trust record still works.
              const chain = async () =>
                (await exec(["vfychain", "-d", `sql:${dir}`, "-u", "1", "-a", leaf, "-a", pem])).stderr;
              expect(await chain(), entry.name).toContain("Chain is good!");
              await removePrintedEntry(exec, home, root);
              expect(await chain(), entry.name).toContain("Chain is bad!");
            }
          }
          const sharedDb = join(shared, ".pki", "nssdb");
          if (image === "ubuntu:26.04") {
            await mkdir(sharedDb, { recursive: true });
            await checked(exec(["certutil", "-N", "-d", `sql:${sharedDb}`, "--empty-password"]));
            const [after] = await install(shared);
            expect(after).toMatchObject({ changed: true, status: { state: "trusted" } });
          }
          expect(await list(sharedDb)).toMatch(/mkcert development CA 4096\s+C,,/u);
        } finally {
          await checked(docker(["stop", name]));
        }
      }
    } finally {
      // NSS protects the key file; keep cleanup scoped to our own fixture.
      await chmod(root, 0o700);
      await rm(root, { recursive: true, force: true });
    }
  },
  300_000,
);
