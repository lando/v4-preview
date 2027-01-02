import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HostUninstallStep } from "@lando/sdk/schema";
import { TEST_CERTIFICATES } from "@lando/sdk/test";

import { writeNssFixture } from "./support/fake-certutil.ts";
import { trusted, withFixture } from "./support/uninstall-nss-fixture.ts";

const browserStep = (steps: ReadonlyArray<HostUninstallStep>) => {
  const step = steps.find(({ id }) => id === "trust-browsers");
  if (step === undefined) throw new Error("Browser undo not listed");
  return step;
};
const ok = { exitCode: 0, stdout: "", stderr: "" };

test.each(["missing", "replaced", "invalid"] as const)(
  "removes the recorded certificate while CAROOT is %s, leaving its unrecorded replacement alone",
  (state) =>
    withFixture(async ({ home, rootFile, addRecords, plan, execute }) => {
      const owned = join(home, ".pki", "nssdb");
      const replacement = join(home, ".local", "share", "pki", "nssdb");
      writeNssFixture(owned, [trusted]);
      writeNssFixture(replacement, [{ ...trusted, pem: TEST_CERTIFICATES.rootB }]);
      await addRecords([owned, replacement]);
      if (state === "missing") await rm(dirname(rootFile), { recursive: true });
      else await writeFile(rootFile, state === "replaced" ? TEST_CERTIFICATES.rootB : "invalid");

      const step = browserStep(await plan());
      expect(step.status).toBe("owned");
      const result = await execute(step, (argv) => {
        expect(argv[2]).toContain(`${owned}/cert9.db`);
        writeNssFixture(owned);
        return ok;
      });
      expect(result.outcome).toBe("completed");
      expect(browserStep(await plan()).status).toBe("skipped");
      using database = new Database(join(replacement, "cert9.db"), { readonly: true });
      expect(database.query("SELECT id FROM nssPublic WHERE a0 = x'00000001'").all()).toEqual([{ id: 1 }]);
    }),
);

test("removes two recorded certificates from a profile outside the current home and browser inventory", () =>
  withFixture(async ({ root, rootFile, addRows, plan, execute }) => {
    const db = join(root, "old-home", "firefox", "my-profile");
    const second = {
      ...trusted,
      pem: TEST_CERTIFICATES.contract.certificate,
      nickname: "mkcert development CA 4097",
    };
    writeNssFixture(db, [trusted, second]);
    await addRows([
      { directory: db, root: trusted.pem },
      { directory: db, root: second.pem },
    ]);
    await rm(rootFile);

    const step = browserStep(await plan());
    expect(step.status).toBe("owned");
    let entries = [trusted, second];
    const result = await execute(step, (argv) => {
      entries = entries.filter(({ nickname }) => !argv[2]?.includes(`'${nickname}'`));
      writeNssFixture(db, entries);
      return ok;
    });
    expect(result.outcome).toBe("completed");
    expect(entries).toEqual([]);
    expect(browserStep(await plan()).status).toBe("skipped");
  }));

test("skips a removed recorded profile but does not treat a symlinked profile as an ordinary directory", () =>
  withFixture(async ({ home, root, addRecords, plan, execute }) => {
    const gone = join(home, "gone");
    const outside = join(root, "outside");
    const unsafe = join(home, "old-profile");
    writeNssFixture(outside, [trusted]);
    await addRecords([gone]);
    expect(browserStep(await plan()).status).toBe("skipped");

    await symlink(outside, unsafe, "junction");
    await addRecords([unsafe, gone]);
    const step = browserStep(await plan());
    expect(step.status).toBe("owned");
    expect(step.change).toBeUndefined();
    const result = await execute(step, () => {
      throw new Error("Browser undo ran for an unsafe database");
    });
    expect(result.outcome).toBe("failed");
  }));

test.each(["missing certificate database", "linked certificate database", "system directory"] as const)(
  "fails closed without an automatic command for a recorded %s",
  (state) =>
    withFixture(async ({ home, root, addRecords, plan, execute }) => {
      const dir = state === "system directory" ? "/etc/pki/nssdb" : join(home, "old-profile");
      if (state !== "system directory") {
        writeNssFixture(dir, [trusted]);
        const cert9 = join(dir, "cert9.db");
        await rm(cert9);
        if (state === "linked certificate database") {
          const outside = join(root, "outside");
          writeNssFixture(outside, [trusted]);
          await symlink(join(outside, "cert9.db"), cert9);
        }
      }
      await addRecords([dir]);

      const step = browserStep(await plan());
      expect(step.status).toBe("owned");
      expect(step.change).toBeUndefined();
      expect(
        (
          await execute(step, () => {
            throw new Error("Browser undo ran without a safe database");
          })
        ).outcome,
      ).toBe("failed");
    }),
);
