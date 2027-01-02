import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HostUninstallStep } from "@lando/sdk/schema";

import { writeNssFixture } from "./support/fake-certutil.ts";
import { trusted, withFixture } from "./support/uninstall-nss-fixture.ts";

const ok = { exitCode: 0, stdout: "", stderr: "" };
const mainDb = (home: string) => join(home, ".pki", "nssdb");
const alternateDb = (home: string) => join(home, ".local", "share", "pki", "nssdb");

const browserStep = (steps: ReadonlyArray<HostUninstallStep>) => {
  const step = steps.find(({ id }) => id === "trust-browsers");
  if (step === undefined) throw new Error("Browser undo not listed");
  return step;
};

test("browser undo offers only the recorded entry and leaves unrecorded entries to manual CA cleanup", () =>
  withFixture(async ({ home, addRecords, plan }) => {
    const owned = mainDb(home);
    const manual = alternateDb(home);
    const distrusted = join(home, ".mozilla", "firefox", "distrusted");
    writeNssFixture(owned, [trusted]);
    writeNssFixture(manual, [trusted]);
    writeNssFixture(distrusted, [{ ...trusted, trust: "p,," }]);
    await addRecords([owned]);

    const steps = await plan();
    const selected = browserStep(steps);
    expect(selected.status).toBe("owned");
    expect(selected.change).toMatchObject({ id: "ca-mkcert:trust-browsers" });
    expect(selected.change?.steps).toMatchObject([
      { privileged: false, argv: ["/bin/sh", "-ec", expect.stringContaining(`${owned}/cert9.db`)] },
    ]);
    expect(selected.change?.steps[0]?.argv[2]).not.toContain("sudo");
    const advice = steps.find(({ id }) => id === "trust")?.detail ?? "";
    for (const directory of [manual, distrusted]) expect(advice).toContain(`${directory}/cert9.db`);
    expect(advice).not.toContain(`${owned}/cert9.db`);
  }));

test("a recorded Snap profile follows current when a refresh copies the database files", () =>
  withFixture(async ({ home, addRecords, plan, execute }) => {
    const snap = join(home, "snap", "chromium");
    const previous = mainDb(join(snap, "41"));
    const next = mainDb(join(snap, "42"));
    const current = mainDb(join(snap, "current"));
    writeNssFixture(previous, [trusted]);
    const salt = Buffer.alloc(20, 0x2a);
    {
      using key = new Database(join(previous, "key4.db"));
      key.run("UPDATE metaData SET item1 = ? WHERE id = 'password'", [salt]);
    }
    await symlink("41", join(snap, "current"), "junction");
    await addRecords([current], createHash("sha256").update(salt).digest("hex"));
    await mkdir(next, { recursive: true });
    await Promise.all(
      ["cert9.db", "key4.db"].map((filename) => copyFile(join(previous, filename), join(next, filename))),
    );
    await rm(join(snap, "current"), { recursive: false });
    await symlink("42", join(snap, "current"), "junction");

    const step = browserStep(await plan());
    expect(step.status).toBe("owned");
    const result = await execute(step, (argv) => {
      if (!argv[2]?.includes(`${current}/cert9.db`)) throw new Error("Command missed Snap current");
      writeNssFixture(current);
      return ok;
    });
    expect(result.outcome).toBe("completed");
    expect(browserStep(await plan()).status).toBe("skipped");
  }));

test("a locked browser fails undo without blocking other cleanup and can be retried after unlock", () =>
  withFixture(async ({ home, addRecords, plan, execute, bucket }) => {
    const locked = mainDb(home);
    const working = join(home, ".mozilla", "firefox", "working");
    for (const db of [locked, working]) writeNssFixture(db, [trusted]);
    await addRecords([locked, working]);
    const before = await Bun.file(bucket.path).text();

    {
      using writer = new Database(join(locked, "cert9.db"));
      writer.run("BEGIN EXCLUSIVE");
      const step = browserStep(await plan());
      expect(step.status).toBe("owned");
      const result = await execute(step, (argv) => {
        expect(argv[2]).toContain(`${working}/cert9.db`);
        writeNssFixture(working);
        return ok;
      });
      expect(result.outcome).toBe("failed");
      expect(result.detail).toBe("");
      expect(result.error).toMatch(/^Removed the local CA from Firefox \(working\)\. Chrome\/Chromium:/u);
      expect(result.error).toMatch(/Chrome\/Chromium[^.]*\blocked\b/u);
      expect(await Bun.file(bucket.path).text()).toBe(before);
    }

    const remaining = browserStep(await plan());
    expect(remaining.status).toBe("owned");
    expect(
      (
        await execute(remaining, (argv) => {
          expect(argv[2]).toContain(`${locked}/cert9.db`);
          writeNssFixture(locked);
          return ok;
        })
      ).outcome,
    ).toBe("completed");
    expect(browserStep(await plan()).status).toBe("skipped");
  }));

test.each(["before planning", "during removal"] as const)(
  "browser undo fails and retains its record when trust is orphaned %s",
  (when) =>
    withFixture(async ({ home, addRecords, plan, execute, bucket }) => {
      const db = mainDb(home);
      writeNssFixture(
        db,
        when === "before planning" ? [trusted] : [trusted, { ...trusted, trustRecord: "pkcs11" }],
      );
      await addRecords([db]);
      const before = await Bun.file(bucket.path).text();
      const deleteCertificateOnly = () => {
        using cert = new Database(join(db, "cert9.db"));
        cert.run("DELETE FROM nssPublic WHERE a0 = x'00000001'");
      };
      if (when === "before planning") deleteCertificateOnly();

      const step = browserStep(await plan());
      expect(step.status).toBe("owned");
      if (when === "before planning") expect(step.change).toBeUndefined();
      const result = await execute(step, () => {
        if (when === "before planning") throw new Error("Browser undo cannot remove a missing certificate");
        deleteCertificateOnly();
        return ok;
      });
      expect(result.outcome).toBe("failed");
      expect(result.error).toContain("Chrome/Chromium");
      expect(await Bun.file(bucket.path).text()).toBe(before);
    }),
);

test("execution skips a clean database and does not touch an entry renamed after planning", () =>
  withFixture(async ({ home, addRecords, plan, execute }) => {
    const cleaned = mainDb(home);
    const renamed = join(home, ".mozilla", "firefox", "renamed");
    for (const db of [cleaned, renamed]) writeNssFixture(db, [trusted]);
    await addRecords([cleaned, renamed]);
    const step = browserStep(await plan());
    writeNssFixture(cleaned);
    writeNssFixture(renamed, [{ ...trusted, nickname: "My CA" }]);

    const result = await execute(step, () => {
      throw new Error("Browser undo ran a command without ownership proof");
    });
    expect(result.outcome).toBe("completed");
  }));

test("an already-renamed recorded entry is manual CA cleanup, not pending browser undo", () =>
  withFixture(async ({ home, addRecords, plan }) => {
    const db = mainDb(home);
    writeNssFixture(db, [{ ...trusted, nickname: "My CA" }]);
    await addRecords([db]);

    const steps = await plan();
    const step = browserStep(steps);
    expect(step.status).toBe("skipped");
    expect(step.change).toBeUndefined();
    const advice = steps.find(({ id }) => id === "trust")?.detail;
    expect(advice).toContain(`${db}/cert9.db`);
    expect(advice).toMatch(/certutil -D [^`]* -n 'My CA'/u);
  }));

test.each(["darwin", "win32"] as const)("%s has no browser trust to undo and says so", (platform) =>
  withFixture(async ({ plan }) => {
    expect(browserStep(await plan(platform))).toMatchObject({
      status: "skipped",
      detail: "No browser trust recorded by Lando remains.",
    });
  }),
);

test("a missing certutil fails owned undo, names the package, and keeps the manual command and the receipt", () =>
  withFixture(async ({ home, tool, addRecords, plan, execute, bucket }) => {
    const db = mainDb(home);
    writeNssFixture(db, [trusted]);
    await addRecords([db]);
    const before = await Bun.file(bucket.path).text();
    await rm(tool);

    const step = browserStep(await plan());
    expect(step.status).toBe("owned");
    expect(step.change?.manual).toContain(`${db}/cert9.db`);
    expect(step.detail).toContain("libnss3-tools");
    const result = await execute(step, () => {
      throw new Error("Browser undo ran without certutil");
    });
    expect(result.outcome).toBe("failed");
    expect(result.error).toContain("libnss3-tools");
    expect(await Bun.file(bucket.path).text()).toBe(before);
  }));

test.each(["{", JSON.stringify({ version: 2, data: {} })])(
  "a bad browser record falls back to manual commands without changing the file",
  (contents) =>
    withFixture(async ({ home, bucket, addRecords, plan }) => {
      const db = mainDb(home);
      writeNssFixture(db, [trusted]);
      await addRecords([db]);
      expect(browserStep(await plan()).status).toBe("owned");
      await writeFile(bucket.path, contents);

      const parts = await plan();
      const browser = browserStep(parts);
      expect(browser.status).toBe("manual");
      expect(browser.change).toBeUndefined();
      expect(browser.detail).not.toContain("certutil -D");
      const advice = parts.find(({ id }) => id === "trust")?.detail;
      expect(advice).toContain("certutil -D");
      expect(advice).toContain(`${db}/cert9.db`);
      expect(await Bun.file(bucket.path).text()).toBe(contents);
    }),
);

test("planning browser cleanup on an unrecorded database creates no state directory or lock", () =>
  withFixture(async ({ root, home, plan }) => {
    writeNssFixture(mainDb(home), [trusted]);
    const before = (await readdir(root, { recursive: true })).sort();

    expect(browserStep(await plan()).status).toBe("skipped");
    expect((await readdir(root, { recursive: true })).sort()).toEqual(before);
  }));

test("Linux still lists a skipped browser undo when there is no local CA or receipt", () =>
  withFixture(async ({ rootFile, plan }) => {
    await rm(rootFile);
    expect(browserStep(await plan()).status).toBe("skipped");
  }));

test("planning does not create the SQLite shared-memory file for an existing WAL", () =>
  withFixture(async ({ home, plan }) => {
    const source = alternateDb(home);
    const db = mainDb(home);
    writeNssFixture(source);
    using cert = new Database(join(source, "cert9.db"));
    cert.exec("PRAGMA journal_mode=WAL; INSERT INTO nssPublic(a0) VALUES (x'00000002');");
    await mkdir(db, { recursive: true });
    for (const filename of ["cert9.db", "cert9.db-wal", "key4.db"]) {
      await copyFile(join(source, filename), join(db, filename));
    }

    await plan();
    expect((await readdir(db)).sort()).toEqual(["cert9.db", "cert9.db-wal", "key4.db"]);
  }));
