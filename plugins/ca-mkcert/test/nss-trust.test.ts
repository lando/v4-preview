import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { Effect } from "effect";

import { discoverNssDatabases } from "../src/nss-databases.ts";
import { makeNssTrust } from "../src/nss-trust.ts";
import { markChanges } from "../src/trust-stores.ts";
import { type FakeCertutil, makeFakeCertutil } from "./support/fake-certutil.ts";
import { CHROMIUM_SANDBOXES, GECKO_FORKS } from "./support/nss-browser-paths.ts";

const { rootA, rootB } = TEST_CERTIFICATES;

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "lando-nss-"));
});
afterEach(() => rm(home, { recursive: true, force: true }));

/** An executable stub named `name` in `<home>/bin`, the PATH tests hand the authority. */
const onPath = async (...names: ReadonlyArray<string>): Promise<string> => {
  const bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  const ext = process.platform === "win32" ? ".cmd" : "";
  for (const name of names) {
    const file = join(bin, `${name}${ext}`);
    await writeFile(file, ext === ".cmd" ? "@echo off\r\n" : "#!/bin/sh\n");
    if (ext === "") await chmod(file, 0o755);
  }
  return bin;
};

const linkDir = (target: string, link: string): Promise<void> =>
  symlink(target, link, process.platform === "win32" ? "junction" : "dir");

const writeCert9 = async (dir: string): Promise<void> => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "cert9.db"), "");
};

const legacyChromium = () => join(home, ".pki", "nssdb");
const firefoxDir = () => join(home, ".mozilla", "firefox");
const xdgFirefoxDir = (configHome = join(home, ".config")) => join(configHome, "mozilla", "firefox");

const writeFirefoxRoot = async (
  root: string,
  profiles: ReadonlyArray<{
    readonly name: string;
    readonly path: string;
    readonly isRelative?: boolean;
    readonly storeId?: string;
    readonly createDb?: boolean;
  }>,
): Promise<void> => {
  await mkdir(root, { recursive: true });
  for (const profile of profiles) {
    if (profile.createDb === false) continue;
    const dir = isAbsolute(profile.path) ? profile.path : join(root, profile.path);
    await writeCert9(dir);
  }
  await writeFile(
    join(root, "profiles.ini"),
    profiles
      .flatMap((profile, index) => [
        `[Profile${index}]`,
        `Name=${profile.name}`,
        ...(profile.isRelative === undefined
          ? [`IsRelative=${isAbsolute(profile.path) ? 0 : 1}`]
          : [`IsRelative=${profile.isRelative ? 1 : 0}`]),
        `Path=${profile.path}`,
        ...(profile.storeId === undefined ? [] : [`StoreID=${profile.storeId}`]),
      ])
      .join("\n"),
  );
};

const writeProfileGroup = async (
  root: string,
  storeId: string,
  rows: ReadonlyArray<{ readonly path: string; readonly name: string; readonly createDb?: boolean }>,
): Promise<string> => {
  const groupsDir = join(root, "Profile Groups");
  await mkdir(groupsDir, { recursive: true });
  const dbPath = join(groupsDir, `${storeId}.sqlite`);
  const db = new Database(dbPath);
  try {
    db.run(
      'CREATE TABLE IF NOT EXISTS "Profiles" (id INTEGER PRIMARY KEY, path TEXT NOT NULL, name TEXT NOT NULL)',
    );
    const insert = db.query('INSERT INTO "Profiles" (path, name) VALUES (?1, ?2)');
    for (const row of rows) {
      if (row.createDb !== false) {
        await writeCert9(isAbsolute(row.path) ? row.path : join(root, row.path));
      }
      insert.run(row.path, row.name);
    }
  } finally {
    db.close();
  }
  return dbPath;
};

const names = async (env: Record<string, string>, platform = "linux") =>
  (await discoverNssDatabases(env, platform)).map(({ name, dir }) => ({ name, dir }));

describe("NSS database discovery", () => {
  test("Chromium uses the legacy cert9.db when it exists, else the XDG one, and ignores empty or cert8-only dirs", async () => {
    const xdg = join(home, "xdg");
    expect(await names({ HOME: home, XDG_DATA_HOME: xdg })).toEqual([]);
    // Empty or cert8-only legacy dir does not count and lets XDG cert9.db win.
    await mkdir(legacyChromium(), { recursive: true });
    await writeFile(join(legacyChromium(), "cert8.db"), "");
    expect(await names({ HOME: home, XDG_DATA_HOME: xdg })).toEqual([]);
    await writeCert9(join(xdg, "pki", "nssdb"));
    expect(await names({ HOME: home, XDG_DATA_HOME: xdg })).toEqual([
      { name: "Chrome and Chromium-based browsers", dir: join(xdg, "pki", "nssdb") },
    ]);
    await writeCert9(legacyChromium());
    expect(await names({ HOME: home, XDG_DATA_HOME: xdg })).toEqual([
      { name: "Chrome and Chromium-based browsers", dir: legacyChromium() },
    ]);
  });

  test("Chromium falls back to ~/.local/share when XDG_DATA_HOME is unset", async () => {
    await writeCert9(join(home, ".local", "share", "pki", "nssdb"));
    expect(await names({ HOME: home })).toEqual([
      { name: "Chrome and Chromium-based browsers", dir: join(home, ".local", "share", "pki", "nssdb") },
    ]);
  });

  test("Firefox counts registered profiles with a cert9.db only", async () => {
    // Given: a relative and an absolute registered profile with cert9.db, a registered cert8-only
    // profile, and an unregistered profile directory with cert9.db
    const absolute = join(home, "elsewhere");
    for (const dir of ["abc.default-release", "old.legacy", "zzz.unregistered"]) {
      await mkdir(join(firefoxDir(), dir), { recursive: true });
    }
    await mkdir(absolute, { recursive: true });
    await writeFile(join(firefoxDir(), "abc.default-release", "cert9.db"), "");
    await writeFile(join(firefoxDir(), "old.legacy", "cert8.db"), "");
    await writeFile(join(firefoxDir(), "zzz.unregistered", "cert9.db"), "");
    await writeFile(join(absolute, "cert9.db"), "");
    await writeFile(
      join(firefoxDir(), "profiles.ini"),
      [
        "[Install4F96D1932A9F858E]",
        "Default=abc.default-release",
        "[Profile0]",
        "Name=default-release",
        "IsRelative=1",
        "Path=abc.default-release",
        "[Profile1]",
        "Name=legacy",
        "IsRelative=1",
        "Path=old.legacy",
        "[Profile2]",
        "Name=work",
        "IsRelative=0",
        `Path=${absolute}`,
        "[Profile3]",
        "Name=duplicate",
        "IsRelative=1",
        "Path=abc.default-release",
        "[General]",
        "Version=2",
      ].join("\n"),
    );
    // Then
    expect(await names({ HOME: home })).toEqual([
      { name: "Firefox (default-release)", dir: join(firefoxDir(), "abc.default-release") },
      { name: "Firefox (work)", dir: absolute },
    ]);
  });

  test("Firefox ignores profiles whose real directory leaves the home or enters a Snap sandbox", async () => {
    // Given: an absolute profile outside HOME and a relative one that symlinks into ~/snap, both with cert9.db
    const outside = await mkdtemp(join(tmpdir(), "lando-nss-outside-"));
    const snapProfile = join(home, "snap", "firefox", "common", ".mozilla", "firefox", "s.default");
    try {
      for (const dir of [outside, snapProfile]) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "cert9.db"), "");
      }
      await mkdir(firefoxDir(), { recursive: true });
      await linkDir(snapProfile, join(firefoxDir(), "linked.default"));
      await writeFile(
        join(firefoxDir(), "profiles.ini"),
        [
          "[Profile0]",
          "Name=outside",
          "IsRelative=0",
          `Path=${outside}`,
          "[Profile1]",
          "Name=snap",
          "IsRelative=1",
          "Path=linked.default",
        ].join("\n"),
      );
      // Then
      expect(await names({ HOME: home })).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("Firefox uses an absolute XDG_CONFIG_HOME for the second profile root", async () => {
    const xdgConfig = join(home, "xdg-config");
    await writeFirefoxRoot(xdgFirefoxDir(), [{ name: "from-default", path: "default.profile" }]);
    await writeFirefoxRoot(xdgFirefoxDir(xdgConfig), [{ name: "from-absolute", path: "absolute.profile" }]);
    expect(await names({ HOME: home, XDG_CONFIG_HOME: xdgConfig })).toEqual([
      { name: "Firefox (from-absolute)", dir: join(xdgFirefoxDir(xdgConfig), "absolute.profile") },
    ]);
  });

  test("Firefox reads ~/.config when XDG_CONFIG_HOME is unset, empty, or relative", async () => {
    const relative = "relative-xdg";
    await writeFirefoxRoot(join(home, relative, "mozilla", "firefox"), [
      { name: "from-relative", path: "relative.profile" },
    ]);
    await writeFirefoxRoot(xdgFirefoxDir(), [{ name: "from-fallback", path: "fallback.profile" }]);
    const expected = [{ name: "Firefox (from-fallback)", dir: join(xdgFirefoxDir(), "fallback.profile") }];
    expect(await names({ HOME: home })).toEqual(expected);
    expect(await names({ HOME: home, XDG_CONFIG_HOME: "" })).toEqual(expected);
    expect(await names({ HOME: home, XDG_CONFIG_HOME: relative })).toEqual(expected);
  });

  test("Firefox suffixes only the colliding XDG row with ~/.config or the normalized custom XDG_CONFIG_HOME", async () => {
    const xdgConfig = join(home, "xdg-config");
    await writeFirefoxRoot(firefoxDir(), [{ name: "default-release", path: "abc.default-release" }]);
    await writeFirefoxRoot(xdgFirefoxDir(), [{ name: "default-release", path: "xyz.default-release" }]);
    await writeFirefoxRoot(xdgFirefoxDir(xdgConfig), [
      { name: "default-release", path: "custom.default-release" },
    ]);
    const defaultExpected = [
      { name: "Firefox (default-release)", dir: join(firefoxDir(), "abc.default-release") },
      { name: "Firefox (default-release, ~/.config)", dir: join(xdgFirefoxDir(), "xyz.default-release") },
    ];
    expect(await names({ HOME: home })).toEqual(defaultExpected);
    expect(await names({ HOME: home, XDG_CONFIG_HOME: `${join(home, ".config")}/` })).toEqual(
      defaultExpected,
    );
    expect(await names({ HOME: home, XDG_CONFIG_HOME: join(home, "sub", "..", ".config") })).toEqual(
      defaultExpected,
    );
    expect(await names({ HOME: home, XDG_CONFIG_HOME: `${xdgConfig}/` })).toEqual([
      { name: "Firefox (default-release)", dir: join(firefoxDir(), "abc.default-release") },
      {
        name: `Firefox (default-release, ${xdgConfig})`,
        dir: join(xdgFirefoxDir(xdgConfig), "custom.default-release"),
      },
    ]);
  });

  test("Firefox collapses XDG_CONFIG_HOME to ~/.config when HOME is a symlink to the same directory", async () => {
    const realHome = join(home, "var-home");
    const homeLink = join(home, "home-link");
    await writeFirefoxRoot(join(realHome, ".mozilla", "firefox"), [
      { name: "default-release", path: "abc.default-release" },
    ]);
    await writeFirefoxRoot(join(realHome, ".config", "mozilla", "firefox"), [
      { name: "default-release", path: "xyz.default-release" },
    ]);
    await linkDir(realHome, homeLink);
    expect(await names({ HOME: homeLink, XDG_CONFIG_HOME: join(realHome, ".config") })).toEqual([
      {
        name: "Firefox (default-release)",
        dir: join(homeLink, ".mozilla", "firefox", "abc.default-release"),
      },
      {
        name: "Firefox (default-release, ~/.config)",
        dir: join(realHome, ".config", "mozilla", "firefox", "xyz.default-release"),
      },
    ]);
  });

  test("Firefox keeps the XDG row plain when names do not collide or the ~/.mozilla entry is out of scope", async () => {
    const snapProfile = join(home, "snap", "firefox", "common", ".mozilla", "firefox", "s.default");
    await writeFirefoxRoot(firefoxDir(), [
      { name: "work", path: "work.profile" },
      { name: "default-release", path: snapProfile },
    ]);
    await writeFirefoxRoot(xdgFirefoxDir(), [{ name: "default-release", path: "xyz.default-release" }]);
    expect(await names({ HOME: home })).toEqual([
      { name: "Firefox (work)", dir: join(firefoxDir(), "work.profile") },
      { name: "Firefox (default-release)", dir: join(xdgFirefoxDir(), "xyz.default-release") },
    ]);
  });

  test("Firefox deduplicates symlinked roots in either direction and per-profile symlinks", async () => {
    await writeFirefoxRoot(firefoxDir(), [{ name: "default-release", path: "abc.default-release" }]);
    await mkdir(join(home, ".config", "mozilla"), { recursive: true });
    await linkDir(firefoxDir(), xdgFirefoxDir());
    expect(await names({ HOME: home })).toEqual([
      { name: "Firefox (default-release)", dir: join(firefoxDir(), "abc.default-release") },
    ]);

    // Reverse: ~/.mozilla/firefox links to ~/.config/mozilla/firefox.
    await rm(xdgFirefoxDir(), { recursive: true, force: true });
    await rm(firefoxDir(), { recursive: true, force: true });
    await writeFirefoxRoot(xdgFirefoxDir(), [{ name: "default-release", path: "xyz.default-release" }]);
    await linkDir(xdgFirefoxDir(), firefoxDir());
    expect(await names({ HOME: home })).toEqual([
      { name: "Firefox (default-release)", dir: join(firefoxDir(), "xyz.default-release") },
    ]);

    // Per-profile symlink across distinct roots.
    await rm(firefoxDir(), { recursive: true, force: true });
    await mkdir(firefoxDir(), { recursive: true });
    await linkDir(join(xdgFirefoxDir(), "xyz.default-release"), join(firefoxDir(), "linked.default"));
    await writeFile(
      join(firefoxDir(), "profiles.ini"),
      "[Profile0]\nName=default-release\nIsRelative=1\nPath=linked.default\n",
    );
    expect(await names({ HOME: home })).toEqual([
      { name: "Firefox (default-release)", dir: join(firefoxDir(), "linked.default") },
    ]);
  });

  test("Firefox refuses native XDG roots outside HOME or inside Snap or Flatpak sandboxes", async () => {
    const outside = await mkdtemp(join(tmpdir(), "lando-nss-xdg-outside-"));
    try {
      await writeFirefoxRoot(xdgFirefoxDir(outside), [{ name: "outside", path: "o.default" }]);
      expect(await names({ HOME: home, XDG_CONFIG_HOME: outside })).toEqual([]);

      // Unrelated Flatpak app dir or Snap app dir is rejected as a native XDG_CONFIG_HOME.
      const otherFlatpak = join(home, ".var", "app", "org.example.Other", "config");
      await writeFirefoxRoot(xdgFirefoxDir(otherFlatpak), [{ name: "other", path: "f.default" }]);
      expect(await names({ HOME: home, XDG_CONFIG_HOME: otherFlatpak })).toEqual([]);

      const otherSnap = join(home, "snap", "other-app", "common", ".mozilla", "firefox");
      await writeFirefoxRoot(otherSnap, [{ name: "snap", path: "s.default" }]);
      await mkdir(join(home, ".config", "mozilla"), { recursive: true });
      await linkDir(otherSnap, xdgFirefoxDir());
      expect(await names({ HOME: home })).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("Firefox normalizes absolute paths, handles omitted IsRelative, and falls back when Name is empty", async () => {
    const custom = join(home, "custom-profile");
    const rel = join(xdgFirefoxDir(), "omitted.default");
    await writeCert9(custom);
    await writeCert9(rel);
    await mkdir(xdgFirefoxDir(), { recursive: true });
    await writeFile(
      join(xdgFirefoxDir(), "profiles.ini"),
      `[Profile0]\nName=\nPath=${custom}/\n[Profile1]\nName=omitted\nPath=omitted.default\n`,
    );
    expect(await names({ HOME: home })).toEqual([
      { name: "Firefox (custom-profile)", dir: custom },
      { name: "Firefox (omitted)", dir: rel },
    ]);
  });

  test("Firefox discovers selectable profiles from Profile Groups SQLite stores across both roots", async () => {
    await writeFirefoxRoot(firefoxDir(), [
      { name: "default-release", path: "abc.personal", storeId: "group-1" },
    ]);
    await writeProfileGroup(firefoxDir(), "group-1", [
      { path: "abc.personal", name: "Personal" },
      { path: "def.work", name: "Work" },
    ]);
    await writeFirefoxRoot(xdgFirefoxDir(), [
      { name: "xdg-main", path: "missing.gone", storeId: "group-2", createDb: false },
    ]);
    await writeProfileGroup(xdgFirefoxDir(), "group-2", [
      { path: "ghi.work", name: "Work" },
      { path: "jkl.play", name: "" },
    ]);
    // Corrupt and traversal StoreIDs are safely ignored.
    await mkdir(join(firefoxDir(), "Profile Groups"), { recursive: true });
    await writeFile(join(firefoxDir(), "Profile Groups", "corrupt.sqlite"), "not sqlite");
    await writeFile(
      join(firefoxDir(), "profiles.ini"),
      `${await Bun.file(join(firefoxDir(), "profiles.ini")).text()}\n[Profile1]\nStoreID=corrupt\n[Profile2]\nStoreID=../escape\n`,
    );
    expect(await names({ HOME: home })).toEqual([
      { name: "Firefox (default-release)", dir: join(firefoxDir(), "abc.personal") },
      { name: "Firefox (Work)", dir: join(firefoxDir(), "def.work") },
      { name: "Firefox (Work, ~/.config)", dir: join(xdgFirefoxDir(), "ghi.work") },
      { name: "Firefox (jkl.play)", dir: join(xdgFirefoxDir(), "jkl.play") },
    ]);
  });

  test("Firefox reads uncheckpointed WAL Profile Groups with uppercase columns and rejects directory cert9.db", async () => {
    const outside = await mkdtemp(join(tmpdir(), "lando-nss-escape-"));
    try {
      await writeCert9(outside);
      // WAL-mode SQLite kept open by a simulated running Firefox, uppercase DDL columns.
      await writeFirefoxRoot(firefoxDir(), [{ name: "main", path: "p0.main", storeId: "wal-group" }]);
      const groupsDir = join(firefoxDir(), "Profile Groups");
      await mkdir(groupsDir, { recursive: true });
      const walPath = join(groupsDir, "wal-group.sqlite");
      await writeCert9(join(firefoxDir(), "p1.wal"));
      const dirCert = join(firefoxDir(), "p4.dircert");
      await mkdir(join(dirCert, "cert9.db"), { recursive: true });
      await writeFile(
        join(firefoxDir(), "profiles.ini"),
        [
          "[Profile0]",
          "Name=main",
          "IsRelative=1",
          "Path=p0.main",
          "StoreID=wal-group",
          "[Profile1]",
          "Name=dircert",
          "IsRelative=1",
          "Path=p4.dircert",
        ].join("\n"),
      );
      const writer = new Database(walPath);
      try {
        writer.run("PRAGMA journal_mode = WAL");
        writer.run(
          'CREATE TABLE "Profiles" (ID INTEGER PRIMARY KEY, PATH TEXT NOT NULL, NAME TEXT NOT NULL)',
        );
        writer.run('INSERT INTO "Profiles" (PATH, NAME) VALUES (?1, ?2)', ["p1.wal", "WAL Profile"]);
        writer.run('INSERT INTO "Profiles" (PATH, NAME) VALUES (?1, ?2)', [outside, "Escaped"]);
        expect(await names({ HOME: home })).toEqual([
          { name: "Firefox (main)", dir: join(firefoxDir(), "p0.main") },
          { name: "Firefox (WAL Profile)", dir: join(firefoxDir(), "p1.wal") },
        ]);
      } finally {
        writer.close();
      }
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "Firefox rejects symlinked profiles.ini, Profile Groups SQLite, cert9.db, and key4.db outside scope",
    async () => {
      const outside = await mkdtemp(join(tmpdir(), "lando-nss-file-escape-"));
      try {
        await writeCert9(outside);
        await writeFirefoxRoot(firefoxDir(), [{ name: "main", path: "p0.main" }]);
        const groupsDir = join(firefoxDir(), "Profile Groups");
        await mkdir(groupsDir, { recursive: true });

        // Symlinked .sqlite pointing outside HOME is rejected.
        const outsideDb = join(outside, "evil.sqlite");
        const ext = new Database(outsideDb);
        ext.run('CREATE TABLE "Profiles" (id INTEGER PRIMARY KEY, path TEXT, name TEXT)');
        ext.run('INSERT INTO "Profiles" (path, name) VALUES (?1, ?2)', ["p2.evil", "Evil"]);
        ext.close();
        await writeCert9(join(firefoxDir(), "p2.evil"));
        await symlink(outsideDb, join(groupsDir, "linked.sqlite"));

        // Profile dir whose cert9.db is a symlink outside HOME is rejected.
        const badCertDir = join(firefoxDir(), "p3.symcert");
        await mkdir(badCertDir, { recursive: true });
        await symlink(join(outside, "cert9.db"), join(badCertDir, "cert9.db"));

        // So is one whose key4.db, which certutil also writes, is.
        const badKeyDir = join(firefoxDir(), "p4.symkey");
        await writeCert9(badKeyDir);
        await writeFile(join(outside, "key4.db"), "");
        await symlink(join(outside, "key4.db"), join(badKeyDir, "key4.db"));
        const danglingKeyDir = join(firefoxDir(), "p5.dangling");
        await writeCert9(danglingKeyDir);
        await symlink(join(outside, "absent.db"), join(danglingKeyDir, "key4.db"));

        await writeFile(
          join(firefoxDir(), "profiles.ini"),
          [
            "[Profile0]",
            "Name=main",
            "IsRelative=1",
            "Path=p0.main",
            "[Profile1]",
            "Name=symcert",
            "IsRelative=1",
            "Path=p3.symcert",
            "StoreID=linked",
            "[Profile2]",
            "Name=symkey",
            "IsRelative=1",
            "Path=p4.symkey",
            "[Profile3]",
            "Name=dangling",
            "IsRelative=1",
            "Path=p5.dangling",
          ].join("\n"),
        );

        // Symlinked profiles.ini pointing outside HOME is ignored.
        await writeFile(join(outside, "profiles.ini"), "[Profile0]\nName=x\nIsRelative=1\nPath=p0.main\n");
        await mkdir(xdgFirefoxDir(), { recursive: true });
        await symlink(join(outside, "profiles.ini"), join(xdgFirefoxDir(), "profiles.ini"));

        expect(await names({ HOME: home })).toEqual([
          { name: "Firefox (main)", dir: join(firefoxDir(), "p0.main") },
        ]);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  test("rejects Snap and Flatpak sandbox roots that widen via symlink to HOME or another directory", async () => {
    await writeFirefoxRoot(firefoxDir(), [{ name: "native", path: "n.default" }]);
    await mkdir(join(home, "snap", "firefox"), { recursive: true });
    await linkDir(home, join(home, "snap", "firefox", "common"));

    const otherDir = join(home, "other-chromium");
    await writeCert9(join(otherDir, "current", ".pki", "nssdb"));
    await linkDir(otherDir, join(home, "snap", "chromium"));

    const escaped = await mkdtemp(join(tmpdir(), "lando-nss-snap-escape-"));
    try {
      await writeCert9(join(escaped, ".pki", "nssdb"));
      await mkdir(join(home, ".var", "app", "com.google.Chrome"), { recursive: true });
      await linkDir(join(escaped, ".pki"), join(home, ".var", "app", "com.google.Chrome", ".pki"));
      expect(await names({ HOME: home })).toEqual([
        { name: "Firefox (native)", dir: join(firefoxDir(), "n.default") },
      ]);
    } finally {
      await rm(escaped, { recursive: true, force: true });
    }
  });

  test("discovers Snap and Flatpak Firefox and Chromium/Chrome databases confined to their sandboxes", async () => {
    // Snap Chromium with current -> <rev> symlink and legacy/XDG fallback
    const snapRev = join(home, "snap", "chromium", "3100");
    await writeCert9(join(snapRev, ".local", "share", "pki", "nssdb"));
    await linkDir(snapRev, join(home, "snap", "chromium", "current"));

    // Flatpak Chromium (XDG data) and Google Chrome (legacy)
    const fpChromium = join(home, ".var", "app", "org.chromium.Chromium", "data", "pki", "nssdb");
    const fpChrome = join(home, ".var", "app", "com.google.Chrome", ".pki", "nssdb");
    await writeCert9(fpChromium);
    await writeCert9(fpChrome);

    // Snap Firefox (both legacy and XDG colliding + Profile Groups)
    const snapFfLegacy = join(home, "snap", "firefox", "common", ".mozilla", "firefox");
    const snapFfXdg = join(home, "snap", "firefox", "common", ".config", "mozilla", "firefox");
    await writeFirefoxRoot(snapFfLegacy, [{ name: "default", path: "s1.default", storeId: "snap-g" }]);
    await writeProfileGroup(snapFfLegacy, "snap-g", [{ path: "s2.dev", name: "Dev" }]);
    await writeFirefoxRoot(snapFfXdg, [{ name: "default", path: "s3.default" }]);

    // Flatpak Firefox (both legacy and XDG colliding + sandbox-escape profile rejected)
    const outside = await mkdtemp(join(tmpdir(), "lando-nss-fp-outside-"));
    try {
      const fpFfLegacy = join(home, ".var", "app", "org.mozilla.firefox", ".mozilla", "firefox");
      const fpFfXdg = join(home, ".var", "app", "org.mozilla.firefox", "config", "mozilla", "firefox");
      await writeCert9(outside);
      await writeFirefoxRoot(fpFfLegacy, [
        { name: "default-release", path: "f1.default-release" },
        { name: "escaped", path: outside, createDb: false },
      ]);
      await writeFirefoxRoot(fpFfXdg, [{ name: "default-release", path: "f2.default-release" }]);

      expect(await names({ HOME: home })).toEqual([
        {
          name: "Chromium (Snap)",
          dir: join(home, "snap", "chromium", "current", ".local", "share", "pki", "nssdb"),
        },
        { name: "Chromium (Flatpak)", dir: fpChromium },
        { name: "Google Chrome (Flatpak)", dir: fpChrome },
        { name: "Firefox (default, Snap)", dir: join(snapFfLegacy, "s1.default") },
        { name: "Firefox (Dev, Snap)", dir: join(snapFfLegacy, "s2.dev") },
        { name: "Firefox (default, Snap .config)", dir: join(snapFfXdg, "s3.default") },
        { name: "Firefox (default-release, Flatpak)", dir: join(fpFfLegacy, "f1.default-release") },
        { name: "Firefox (default-release, Flatpak config)", dir: join(fpFfXdg, "f2.default-release") },
      ]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("falls back to XDG Chromium when ~/.pki/nssdb points outside native scope", async () => {
    const outside = await mkdtemp(join(tmpdir(), "lando-nss-chromium-outside-"));
    const xdg = join(home, ".local", "share", "pki", "nssdb");
    try {
      await writeCert9(outside);
      await mkdir(join(home, ".pki"), { recursive: true });
      await linkDir(outside, legacyChromium());
      await writeCert9(xdg);
      expect(await names({ HOME: home })).toEqual([{ name: "Chrome and Chromium-based browsers", dir: xdg }]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("finds nothing without a home directory or off Linux", async () => {
    await writeCert9(legacyChromium());
    expect(await names({})).toEqual([]);
    expect(await names({ HOME: home }, "darwin")).toEqual([]);
    expect(await names({ HOME: home }, "win32")).toEqual([]);
  });

  const rows = async (env: Record<string, string>, platform = "linux") =>
    (await discoverNssDatabases(env, platform)).map(({ name, browser, dir }) => ({ name, browser, dir }));

  test.each(GECKO_FORKS)(
    "$name discovers native and Flatpak profiles in legacy and applicable XDG roots",
    async (fork) => {
      const xdgConfig = join(home, "xdg-config");
      await writeFirefoxRoot(join(home, fork.legacy), [{ name: "legacy", path: "l.default" }]);
      const expected: Array<{ name: string; browser: string; dir: string }> = [
        {
          name: `${fork.name} (legacy)`,
          browser: fork.name,
          dir: join(home, fork.legacy, "l.default"),
        },
      ];
      if (fork.xdg !== undefined) {
        await writeFirefoxRoot(join(xdgConfig, fork.xdg), [{ name: "xdg", path: "x.default" }]);
        expected.push({
          name: `${fork.name} (xdg)`,
          browser: fork.name,
          dir: join(xdgConfig, fork.xdg, "x.default"),
        });
      } else {
        await writeFirefoxRoot(join(xdgConfig, "waterfox"), [{ name: "ignored", path: "i.default" }]);
      }
      await writeFirefoxRoot(join(home, fork.flatpakLegacy), [{ name: "flatpak", path: "f.default" }]);
      expected.push({
        name: `${fork.name} (flatpak, Flatpak)`,
        browser: fork.name,
        dir: join(home, fork.flatpakLegacy, "f.default"),
      });
      if (fork.flatpakXdg !== undefined) {
        await writeFirefoxRoot(join(home, fork.flatpakXdg), [{ name: "flatpak-xdg", path: "fx.default" }]);
        expected.push({
          name: `${fork.name} (flatpak-xdg, Flatpak)`,
          browser: fork.name,
          dir: join(home, fork.flatpakXdg, "fx.default"),
        });
      }
      expect(await rows({ HOME: home, XDG_CONFIG_HOME: xdgConfig })).toEqual(expected);
    },
  );

  test("Zen reads ~/.config when XDG_CONFIG_HOME is unset", async () => {
    await writeFirefoxRoot(join(home, ".config", "zen"), [
      { name: "from-fallback", path: "fallback.profile" },
    ]);
    expect(await rows({ HOME: home })).toEqual([
      {
        name: "Zen (from-fallback)",
        browser: "Zen",
        dir: join(home, ".config", "zen", "fallback.profile"),
      },
    ]);
  });

  test("Firefox rows still name the browser Firefox", async () => {
    await writeFirefoxRoot(firefoxDir(), [{ name: "default-release", path: "abc.default-release" }]);
    expect(await rows({ HOME: home })).toEqual([
      {
        name: "Firefox (default-release)",
        browser: "Firefox",
        dir: join(firefoxDir(), "abc.default-release"),
      },
    ]);
  });

  test("missing Gecko roots create nothing", async () => {
    const beforeHome = [...(await readdir(home))].sort();
    expect(await rows({ HOME: home })).toEqual([]);
    expect([...(await readdir(home))].sort()).toEqual(beforeHome);

    await mkdir(join(home, ".zen"), { recursive: true });
    await mkdir(join(home, ".config", "zen"), { recursive: true });
    expect(await rows({ HOME: home })).toEqual([]);
    expect(await readdir(join(home, ".zen"))).toEqual([]);
    expect(await readdir(join(home, ".config", "zen"))).toEqual([]);
  });

  test("Zen rejects a symlinked XDG profile outside HOME", async () => {
    const outside = await mkdtemp(join(tmpdir(), "lando-nss-zen-outside-"));
    try {
      await writeCert9(outside);
      const xdgRoot = join(home, ".config", "zen");
      await writeFirefoxRoot(xdgRoot, [{ name: "escape", path: "linked.default", createDb: false }]);
      await linkDir(outside, join(xdgRoot, "linked.default"));
      expect(await rows({ HOME: home })).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("native Zen rejects a profile symlink into another browser's Flatpak sandbox", async () => {
    const legacy = join(home, ".zen");
    const other = join(home, ".var/app/org.mozilla.firefox/.mozilla/firefox/ff.default");
    await writeCert9(other);
    await writeFirefoxRoot(legacy, [{ name: "cross", path: "linked.default", createDb: false }]);
    await linkDir(other, join(legacy, "linked.default"));
    expect(await rows({ HOME: home })).toEqual([]);
  });

  test("Flatpak Zen follows a profile symlink within its sandbox", async () => {
    const root = join(home, ".var/app/app.zen_browser.zen/.zen");
    await writeFirefoxRoot(root, [{ name: "intra", path: "linked.default", createDb: false }]);
    await writeCert9(join(root, "real.default"));
    await linkDir(join(root, "real.default"), join(root, "linked.default"));
    expect(await rows({ HOME: home })).toEqual([
      { name: "Zen (intra, Flatpak)", browser: "Zen", dir: join(root, "linked.default") },
    ]);
  });

  test("Flatpak Zen rejects a sandbox root that links to HOME", async () => {
    await mkdir(join(home, ".var", "app"), { recursive: true });
    await linkDir(home, join(home, ".var", "app", "app.zen_browser.zen"));
    await writeFirefoxRoot(join(home, ".zen"), [{ name: "native", path: "n.default" }]);
    expect(await rows({ HOME: home })).toEqual([
      { name: "Zen (native)", browser: "Zen", dir: join(home, ".zen", "n.default") },
    ]);
  });

  test.each(GECKO_FORKS.filter((fork) => fork.xdg !== undefined))(
    "$name collapses duplicate real paths and suffixes colliding XDG names",
    async (fork) => {
      const xdg = fork.xdg;
      if (xdg === undefined) throw new Error("expected an XDG root");
      const xdgConfig = join(home, "xdg-config");
      const legacyRoot = join(home, fork.legacy);
      const xdgRoot = join(xdgConfig, xdg);
      await writeFirefoxRoot(legacyRoot, [{ name: "default", path: "abc.default" }]);
      await mkdir(join(xdgRoot, ".."), { recursive: true });
      await linkDir(legacyRoot, xdgRoot);
      expect(await rows({ HOME: home, XDG_CONFIG_HOME: xdgConfig })).toEqual([
        {
          name: `${fork.name} (default)`,
          browser: fork.name,
          dir: join(legacyRoot, "abc.default"),
        },
      ]);

      await rm(xdgRoot, { recursive: true, force: true });
      await writeFirefoxRoot(xdgRoot, [{ name: "default", path: "xyz.default" }]);
      expect(await rows({ HOME: home, XDG_CONFIG_HOME: xdgConfig })).toEqual([
        {
          name: `${fork.name} (default)`,
          browser: fork.name,
          dir: join(legacyRoot, "abc.default"),
        },
        {
          name: `${fork.name} (default, ${xdgConfig})`,
          browser: fork.name,
          dir: join(xdgRoot, "xyz.default"),
        },
      ]);
    },
  );
});

const nss = (certutil: FakeCertutil, path: string) =>
  makeNssTrust({ processRunner: certutil.service, env: { HOME: home, PATH: path }, platform: "linux" });

const inspect = (certutil: FakeCertutil, path: string) =>
  Effect.runPromise(nss(certutil, path).inspect(rootA));

const CHROMIUM = { id: "nss", name: "Chrome and Chromium-based browsers" };

describe("NSS trust", () => {
  test.each(
    CHROMIUM_SANDBOXES.flatMap(({ name, browser, legacy, fallback }) => [
      { name, browser, layout: "legacy only", target: legacy, databases: [legacy] },
      { name, browser, layout: "fallback only", target: fallback, databases: [fallback] },
      { name, browser, layout: "both locations", target: legacy, databases: [legacy, fallback] },
    ]),
  )("$name installs trust in the expected database with $layout", async (entry) => {
    const dirs = entry.databases.map((db) => join(home, db));
    await Promise.all(dirs.map(writeCert9));
    await writeFile(join(home, "rootCA.pem"), rootA);
    const certutil = makeFakeCertutil(Object.fromEntries(dirs.map((dir) => [dir, []])));
    const trust = nss(certutil, await onPath("certutil"));
    const before = await Effect.runPromise(trust.inspect(rootA));

    const after = await Effect.runPromise(trust.install(home, rootA, before));

    expect(after.map(({ status }) => status)).toEqual([
      {
        id: "nss",
        name: entry.name,
        location: join(home, entry.target),
        state: "trusted",
        detail: `Restart ${entry.browser} to use it.`,
      },
    ]);
  });

  test.each([
    {
      managers: ["apt", "dnf"],
      remediation: "Run `sudo apt install libnss3-tools`, then run `lando setup`.",
    },
    { managers: ["dnf", "yum"], remediation: "Run `sudo dnf install nss-tools`, then run `lando setup`." },
    { managers: ["yum"], remediation: "Run `sudo yum install nss-tools`, then run `lando setup`." },
    {
      managers: ["zypper"],
      remediation: "Run `sudo zypper install mozilla-nss-tools`, then run `lando setup`.",
    },
    { managers: ["pacman"], remediation: "Run `sudo pacman -S nss`, then run `lando setup`." },
    { managers: [], remediation: "Install NSS's certutil, then run `lando setup`." },
  ])(
    "without certutil each database is unknown; with $managers the remediation names the package",
    async ({ managers, remediation }) => {
      await writeCert9(legacyChromium());
      const certutil = makeFakeCertutil();
      const rows = await inspect(certutil, await onPath(...managers));
      expect(rows.map(({ status }) => status)).toEqual([
        {
          ...CHROMIUM,
          location: legacyChromium(),
          state: "unknown",
          reason: "tool-missing",
          detail: "NSS's certutil is not installed, so Lando cannot check or update this browser database.",
          remediation,
        },
      ]);
      expect(certutil.calls()).toEqual([]);
    },
  );

  test("a TLS-trusted root under a foreign nickname counts as trusted", async () => {
    const certutil = makeFakeCertutil({
      [legacyChromium()]: [
        { nickname: "Other Root", trust: "C,,", pem: rootB },
        { nickname: "My Dev Root", trust: "CT,c,", pem: rootA },
      ],
    });
    await writeCert9(legacyChromium());
    const rows = await inspect(certutil, await onPath("certutil"));
    expect(rows.map(({ status }) => status)).toEqual([
      { ...CHROMIUM, location: legacyChromium(), state: "trusted" },
    ]);
  });

  test("a root present without TLS trust is reported and never overridden", async () => {
    const certutil = makeFakeCertutil({
      [legacyChromium()]: [{ nickname: "mkcert development CA 4096", trust: ",C,", pem: rootA }],
    });
    await writeCert9(legacyChromium());
    const trust = nss(certutil, await onPath("certutil"));
    const before = await Effect.runPromise(trust.inspect(rootA));
    const after = await Effect.runPromise(trust.install(home, rootA, before));
    expect(after.map(({ status }) => status)).toEqual([
      {
        ...CHROMIUM,
        location: legacyChromium(),
        state: "untrusted",
        reason: "not-trusted-for-tls",
        detail: "The database holds the local CA but does not trust it to identify websites.",
        remediation:
          "In Chrome or your Chromium-based browser's certificate settings, trust the local CA to identify websites, then run `lando doctor`.",
      },
    ]);
    expect(certutil.calls().filter(({ args }) => args[0] === "-A")).toEqual([]);
  });

  test("install adds the root under mkcert's decimal-serial nickname and re-inspects that database", async () => {
    // Given: a Chromium database without the root and a Firefox profile that already trusts it
    const profile = join(firefoxDir(), "p.default");
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, "cert9.db"), "");
    await writeFile(
      join(firefoxDir(), "profiles.ini"),
      "[Profile0]\nName=default\nIsRelative=1\nPath=p.default\n",
    );
    await writeCert9(legacyChromium());
    await writeFile(join(home, "rootCA.pem"), rootA);
    const certutil = makeFakeCertutil({
      [legacyChromium()]: [{ nickname: "Other Root", trust: "C,,", pem: rootB }],
      [profile]: [{ nickname: "Lando", trust: "C,,", pem: rootA }],
    });
    const path = await onPath("certutil");
    const trust = nss(certutil, path);
    const before = await Effect.runPromise(trust.inspect(rootA));
    expect(before.map(({ status }) => status.reason)).toEqual(["missing", undefined]);
    const listingsBefore = certutil.calls().length;
    // When
    const after = await Effect.runPromise(trust.install(home, rootA, before));
    // Then
    const writes = certutil.calls().slice(listingsBefore);
    expect(writes[0]).toEqual({
      cmd: join(path, process.platform === "win32" ? "certutil.cmd" : "certutil"),
      args: [
        "-A",
        "-d",
        `sql:${legacyChromium()}`,
        "-t",
        "C,,",
        "-n",
        "mkcert development CA 4096",
        "-i",
        join(home, "rootCA.pem"),
      ],
    });
    // Only the database it wrote is read again.
    expect(writes.slice(1).every(({ args }) => args.includes(`sql:${legacyChromium()}`))).toBe(true);
    expect(after.map(({ status }) => status)).toEqual([
      {
        ...CHROMIUM,
        location: legacyChromium(),
        state: "trusted",
        detail: "Restart Chrome or your Chromium-based browser to use it.",
      },
      { id: "nss", name: "Firefox (default)", location: profile, state: "trusted" },
    ]);
  });

  test("install writes a trust record that a sandboxed browser's older NSS can read", async () => {
    const dir = join(home, "snap/brave/current/.pki/nssdb");
    await writeCert9(dir);
    await writeFile(join(home, "rootCA.pem"), rootA);
    const certutil = makeFakeCertutil({ [dir]: [] });
    const trust = nss(certutil, await onPath("certutil"));

    await Effect.runPromise(trust.install(home, rootA, await Effect.runPromise(trust.inspect(rootA))));

    expect(certutil.entries(dir)?.map(({ trust, trustRecord }) => ({ trust, trustRecord }))).toEqual([
      { trust: "C,,", trustRecord: "nss" },
    ]);
  });

  test("certutil never loads the PKCS #11 modules a sandboxed browser configured", async () => {
    const dir = join(home, "snap/brave/current/.pki/nssdb");
    await writeCert9(dir);
    await writeFile(
      join(dir, "pkcs11.txt"),
      "library=/home/me/snap/brave/current/planted.so\nname=planted\n",
    );
    await writeFile(join(home, "rootCA.pem"), rootA);
    const certutil = makeFakeCertutil({ [dir]: [] });
    const trust = nss(certutil, await onPath("certutil"));

    const after = await Effect.runPromise(
      trust.install(home, rootA, await Effect.runPromise(trust.inspect(rootA))),
    );

    expect(after.map(({ status }) => status.state)).toEqual(["trusted"]);
    expect(certutil.moduleConfigs()).toEqual([]);
    expect(certutil.opened().filter((opened) => existsSync(opened))).toEqual([]);
  });

  test("a database Lando cannot link into a temporary directory is unknown", async () => {
    await writeCert9(legacyChromium());
    const certutil = makeFakeCertutil({ [legacyChromium()]: [] });
    const path = await onPath("certutil");
    const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
    const absent = join(home, "absent");
    Object.assign(process.env, { TMPDIR: absent, TMP: absent, TEMP: absent });
    try {
      const rows = await inspect(certutil, path);
      expect(rows.map(({ status }) => status)).toEqual([
        {
          ...CHROMIUM,
          location: legacyChromium(),
          state: "unknown",
          reason: "inspection-failed",
          detail: expect.stringContaining(
            `Cannot link ${legacyChromium()} into a temporary directory: ENOENT`,
          ),
          remediation:
            "Close Chrome or your Chromium-based browser if the database is locked, then run `lando doctor`.",
        },
      ]);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("a failed write leaves the database untrusted with certutil's error", async () => {
    await writeCert9(legacyChromium());
    const certutil = makeFakeCertutil(
      { [legacyChromium()]: [] },
      { addError: "certutil: could not add certificate: SEC_ERROR_LOCKED_DATABASE" },
    );
    const trust = nss(certutil, await onPath("certutil"));
    const after = await Effect.runPromise(
      trust.install(home, rootA, await Effect.runPromise(trust.inspect(rootA))),
    );
    expect(after.map(({ status }) => status)).toEqual([
      {
        ...CHROMIUM,
        location: legacyChromium(),
        state: "untrusted",
        reason: "install-failed",
        detail: "certutil: could not add certificate: SEC_ERROR_LOCKED_DATABASE",
        remediation:
          "Close Chrome or your Chromium-based browser if it reports the database is locked, then run `lando setup` again.",
      },
    ]);
  });

  test("a database too large to search fully is unknown and never written", async () => {
    // Given: 21 TLS-trusted foreign roots listed before the local CA, one past the search cap
    await writeCert9(legacyChromium());
    await writeFile(join(home, "rootCA.pem"), rootA);
    const certutil = makeFakeCertutil({
      [legacyChromium()]: [
        ...Array.from({ length: 21 }, (_, index) => ({
          nickname: `Other ${index}`,
          trust: "C,,",
          pem: rootB,
        })),
        { nickname: "Lando", trust: "C,,", pem: rootA },
      ],
    });
    const trust = nss(certutil, await onPath("certutil"));
    // When
    const after = await Effect.runPromise(
      trust.install(home, rootA, await Effect.runPromise(trust.inspect(rootA))),
    );
    // Then
    expect(after.map(({ status }) => status)).toEqual([
      {
        ...CHROMIUM,
        location: legacyChromium(),
        state: "unknown",
        reason: "inspection-incomplete",
        detail:
          "The database holds 22 certificates; Lando checked 20 and did not find the local CA, leaving 2 unchecked.",
        remediation:
          "Check whether Chrome or your Chromium-based browser's certificate settings trust the local CA, then run `lando doctor`.",
      },
    ]);
    expect(certutil.calls().filter(({ args }) => args[0] === "-A")).toEqual([]);
  });

  test("a database certutil cannot read is unknown", async () => {
    await writeCert9(legacyChromium());
    const certutil = makeFakeCertutil({});
    const [row] = await inspect(certutil, await onPath("certutil"));
    expect(row?.status).toMatchObject({ state: "unknown", reason: "inspection-failed" });
    expect(row?.status.detail).toContain("SEC_ERROR_BAD_DATABASE");
  });

  test.each(GECKO_FORKS)("$name restart and locked-database remediation name $name", async (fork) => {
    const profile = join(home, fork.legacy, "p.default");
    await writeFirefoxRoot(join(home, fork.legacy), [{ name: "default", path: "p.default" }]);
    await writeFile(join(home, "rootCA.pem"), rootA);
    const path = await onPath("certutil");

    const installed = makeFakeCertutil({ [profile]: [] });
    const trusted = nss(installed, path);
    const afterInstall = await Effect.runPromise(
      trusted.install(home, rootA, await Effect.runPromise(trusted.inspect(rootA))),
    );
    expect(afterInstall.map(({ status }) => status)).toEqual([
      {
        id: "nss",
        name: `${fork.name} (default)`,
        location: profile,
        state: "trusted",
        detail: `Restart ${fork.name} to use it.`,
      },
    ]);

    const locked = makeFakeCertutil(
      { [profile]: [] },
      { addError: "certutil: could not add certificate: SEC_ERROR_LOCKED_DATABASE" },
    );
    const failed = nss(locked, path);
    const afterFail = await Effect.runPromise(
      failed.install(home, rootA, await Effect.runPromise(failed.inspect(rootA))),
    );
    expect(afterFail.map(({ status }) => status)).toEqual([
      {
        id: "nss",
        name: `${fork.name} (default)`,
        location: profile,
        state: "untrusted",
        reason: "install-failed",
        detail: "certutil: could not add certificate: SEC_ERROR_LOCKED_DATABASE",
        remediation: `Close ${fork.name} if it reports the database is locked, then run \`lando setup\` again.`,
      },
    ]);
  });

  test("install and markChanges trust colliding Firefox profiles in both roots independently", async () => {
    const mozillaProfile = join(firefoxDir(), "abc.default-release");
    const xdgProfile = join(xdgFirefoxDir(), "xyz.default-release");
    await writeFirefoxRoot(firefoxDir(), [{ name: "default-release", path: "abc.default-release" }]);
    await writeFirefoxRoot(xdgFirefoxDir(), [{ name: "default-release", path: "xyz.default-release" }]);
    await writeFile(join(home, "rootCA.pem"), rootA);
    const certutil = makeFakeCertutil({
      [mozillaProfile]: [{ nickname: "Lando", trust: "C,,", pem: rootA }],
      [xdgProfile]: [],
    });
    const trust = nss(certutil, await onPath("certutil"));
    const before = await Effect.runPromise(trust.inspect(rootA));
    const after = await Effect.runPromise(trust.install(home, rootA, before));
    const changes = markChanges(
      before.map(({ status }) => status),
      after.map(({ status }) => status),
    );
    expect(changes).toEqual([
      {
        id: "nss",
        name: "Firefox (default-release)",
        location: mozillaProfile,
        state: "trusted",
        changed: false,
      },
      {
        id: "nss",
        name: "Firefox (default-release, ~/.config)",
        location: xdgProfile,
        state: "trusted",
        detail: "Restart Firefox to use it.",
        changed: true,
      },
    ]);
  });
});
