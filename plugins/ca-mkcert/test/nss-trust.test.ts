import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { Effect } from "effect";

import { discoverNssDatabases, linuxFirefoxProfileRoots } from "../src/nss-databases.ts";
import { INSTALL_NSS_CERTUTIL } from "../src/nss-tool-change.ts";
import { makeNssTrust } from "../src/nss-trust.ts";
import { markChanges } from "../src/trust-stores.ts";
import { type FakeCertutil, makeFakeCertutil } from "./support/fake-certutil.ts";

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
  for (const name of names) {
    await writeFile(join(bin, name), "#!/bin/sh\n");
    await chmod(join(bin, name), 0o755);
  }
  return bin;
};

const legacyChromium = () => join(home, ".pki", "nssdb");
const firefoxDir = () => join(home, ".mozilla", "firefox");
const xdgFirefoxDir = (configHome = join(home, ".config")) => join(configHome, "mozilla", "firefox");

const writeFirefoxRoot = async (
  root: string,
  profiles: ReadonlyArray<{ name: string; path: string; dir?: string }>,
): Promise<void> => {
  await mkdir(root, { recursive: true });
  for (const profile of profiles) {
    const dir = profile.dir ?? join(root, profile.path);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "cert9.db"), "");
  }
  await writeFile(
    join(root, "profiles.ini"),
    profiles
      .flatMap((profile, index) => [
        `[Profile${index}]`,
        `Name=${profile.name}`,
        profile.dir === undefined ? "IsRelative=1" : "IsRelative=0",
        `Path=${profile.dir ?? profile.path}`,
      ])
      .join("\n"),
  );
};

const names = async (env: Record<string, string>, platform = "linux") =>
  (await discoverNssDatabases(env, platform)).map(({ name, dir }) => ({ name, dir }));

describe("NSS database discovery", () => {
  test("Chromium uses the legacy database when it exists, else the XDG one", async () => {
    const xdg = join(home, "xdg");
    expect(await names({ HOME: home, XDG_DATA_HOME: xdg })).toEqual([]);
    await mkdir(join(xdg, "pki", "nssdb"), { recursive: true });
    expect(await names({ HOME: home, XDG_DATA_HOME: xdg })).toEqual([
      { name: "Chrome and Chromium", dir: join(xdg, "pki", "nssdb") },
    ]);
    await mkdir(legacyChromium(), { recursive: true });
    expect(await names({ HOME: home, XDG_DATA_HOME: xdg })).toEqual([
      { name: "Chrome and Chromium", dir: legacyChromium() },
    ]);
  });

  test("Chromium falls back to ~/.local/share when XDG_DATA_HOME is unset", async () => {
    await mkdir(join(home, ".local", "share", "pki", "nssdb"), { recursive: true });
    expect(await names({ HOME: home })).toEqual([
      { name: "Chrome and Chromium", dir: join(home, ".local", "share", "pki", "nssdb") },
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
      await symlink(snapProfile, join(firefoxDir(), "linked.default"));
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

  test("Linux Firefox profile roots use normalized posix paths and ignore non-posix values", () => {
    expect(linuxFirefoxProfileRoots("/home/u", {})).toEqual([
      "/home/u/.mozilla/firefox",
      "/home/u/.config/mozilla/firefox",
    ]);
    expect(linuxFirefoxProfileRoots("/home/u", { XDG_CONFIG_HOME: "/xdg/" })).toEqual([
      "/home/u/.mozilla/firefox",
      "/xdg/mozilla/firefox",
    ]);
    expect(linuxFirefoxProfileRoots("/home/u", { XDG_CONFIG_HOME: "/home/u/a/../.config/" })).toEqual([
      "/home/u/.mozilla/firefox",
      "/home/u/.config/mozilla/firefox",
    ]);
    for (const ignored of ["", "relative", "\\xdg", "C:\\xdg"]) {
      expect(linuxFirefoxProfileRoots("/home/u", { XDG_CONFIG_HOME: ignored })).toEqual([
        "/home/u/.mozilla/firefox",
        "/home/u/.config/mozilla/firefox",
      ]);
    }
  });

  test("Firefox finds profiles under the XDG config folder", async () => {
    await writeFirefoxRoot(xdgFirefoxDir(), [{ name: "default-release", path: "abc.default-release" }]);
    expect(await names({ HOME: home })).toEqual([
      { name: "Firefox (default-release)", dir: join(xdgFirefoxDir(), "abc.default-release") },
    ]);
  });

  test("Firefox uses an absolute XDG_CONFIG_HOME for the second profile root", async () => {
    const xdgConfig = join(home, "xdg-config");
    await writeFirefoxRoot(xdgFirefoxDir(), [{ name: "from-default", path: "default.profile" }]);
    await writeFirefoxRoot(xdgFirefoxDir(xdgConfig), [{ name: "from-absolute", path: "absolute.profile" }]);
    expect(await names({ HOME: home, XDG_CONFIG_HOME: xdgConfig })).toEqual([
      { name: "Firefox (from-absolute)", dir: join(xdgFirefoxDir(xdgConfig), "absolute.profile") },
    ]);
  });

  test("Firefox ignores an empty or relative XDG_CONFIG_HOME and reads ~/.config instead", async () => {
    const relative = "relative-xdg";
    await writeFirefoxRoot(join(home, relative, "mozilla", "firefox"), [
      { name: "from-relative", path: "relative.profile" },
    ]);
    await writeFirefoxRoot(xdgFirefoxDir(), [{ name: "from-fallback", path: "fallback.profile" }]);
    const expected = [{ name: "Firefox (from-fallback)", dir: join(xdgFirefoxDir(), "fallback.profile") }];
    expect(await names({ HOME: home, XDG_CONFIG_HOME: relative })).toEqual(expected);
    expect(await names({ HOME: home, XDG_CONFIG_HOME: "" })).toEqual(expected);
  });

  test("Firefox suffixes only the XDG row when both roots still have the same profile name", async () => {
    await writeFirefoxRoot(firefoxDir(), [{ name: "default-release", path: "abc.default-release" }]);
    await writeFirefoxRoot(xdgFirefoxDir(), [{ name: "default-release", path: "xyz.default-release" }]);
    const expected = [
      { name: "Firefox (default-release)", dir: join(firefoxDir(), "abc.default-release") },
      {
        name: "Firefox (default-release, ~/.config)",
        dir: join(xdgFirefoxDir(), "xyz.default-release"),
      },
    ];
    expect(await names({ HOME: home })).toEqual(expected);
    // Trailing slashes or dot-segments pointing at ~/.config still collapse to ~/.config.
    expect(await names({ HOME: home, XDG_CONFIG_HOME: `${join(home, ".config")}/` })).toEqual(expected);
    expect(await names({ HOME: home, XDG_CONFIG_HOME: join(home, "sub", "..", ".config") })).toEqual(
      expected,
    );
  });

  test("Firefox uses the normalized custom XDG_CONFIG_HOME path when colliding profiles live outside ~/.config", async () => {
    const xdgConfig = join(home, "xdg-config");
    await writeFirefoxRoot(firefoxDir(), [{ name: "default-release", path: "abc.default-release" }]);
    await writeFirefoxRoot(xdgFirefoxDir(xdgConfig), [
      { name: "default-release", path: "xyz.default-release" },
    ]);
    expect(await names({ HOME: home, XDG_CONFIG_HOME: `${xdgConfig}/` })).toEqual([
      { name: "Firefox (default-release)", dir: join(firefoxDir(), "abc.default-release") },
      {
        name: `Firefox (default-release, ${xdgConfig})`,
        dir: join(xdgFirefoxDir(xdgConfig), "xyz.default-release"),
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
    await symlink(realHome, homeLink);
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
    await mkdir(snapProfile, { recursive: true });
    await writeFile(join(snapProfile, "cert9.db"), "");
    await writeFirefoxRoot(firefoxDir(), [
      { name: "work", path: "work.profile" },
      { name: "default-release", path: "snap-link", dir: snapProfile },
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
    await symlink(firefoxDir(), xdgFirefoxDir());
    expect(await names({ HOME: home })).toEqual([
      { name: "Firefox (default-release)", dir: join(firefoxDir(), "abc.default-release") },
    ]);

    // Reverse: ~/.mozilla/firefox links to ~/.config/mozilla/firefox.
    await rm(xdgFirefoxDir());
    await rm(firefoxDir(), { recursive: true, force: true });
    await writeFirefoxRoot(xdgFirefoxDir(), [{ name: "default-release", path: "xyz.default-release" }]);
    await symlink(xdgFirefoxDir(), firefoxDir());
    expect(await names({ HOME: home })).toEqual([
      { name: "Firefox (default-release)", dir: join(firefoxDir(), "xyz.default-release") },
    ]);

    // Per-profile symlink across distinct roots.
    await rm(firefoxDir());
    await mkdir(firefoxDir(), { recursive: true });
    await symlink(join(xdgFirefoxDir(), "xyz.default-release"), join(firefoxDir(), "linked.default"));
    await writeFile(
      join(firefoxDir(), "profiles.ini"),
      "[Profile0]\nName=default-release\nIsRelative=1\nPath=linked.default\n",
    );
    expect(await names({ HOME: home })).toEqual([
      { name: "Firefox (default-release)", dir: join(firefoxDir(), "linked.default") },
    ]);
  });

  test("Firefox refuses XDG roots outside HOME or inside Snap or Flatpak sandboxes", async () => {
    const outside = await mkdtemp(join(tmpdir(), "lando-nss-xdg-outside-"));
    try {
      await writeFirefoxRoot(xdgFirefoxDir(outside), [{ name: "outside", path: "o.default" }]);
      expect(await names({ HOME: home, XDG_CONFIG_HOME: outside })).toEqual([]);

      const flatpakConfig = join(home, ".var", "app", "org.mozilla.firefox", "config");
      await writeFirefoxRoot(xdgFirefoxDir(flatpakConfig), [{ name: "flatpak", path: "f.default" }]);
      expect(await names({ HOME: home, XDG_CONFIG_HOME: flatpakConfig })).toEqual([]);

      const snapRoot = join(home, "snap", "firefox", "common", ".mozilla", "firefox");
      await writeFirefoxRoot(snapRoot, [{ name: "snap", path: "s.default" }]);
      await mkdir(join(home, ".config", "mozilla"), { recursive: true });
      await symlink(snapRoot, xdgFirefoxDir());
      expect(await names({ HOME: home })).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("Firefox normalizes absolute profile paths and falls back to the directory name when Name is empty", async () => {
    const custom = join(home, "custom-profile");
    await mkdir(custom, { recursive: true });
    await writeFile(join(custom, "cert9.db"), "");
    await mkdir(xdgFirefoxDir(), { recursive: true });
    await writeFile(
      join(xdgFirefoxDir(), "profiles.ini"),
      `[Profile0]\nName=\nIsRelative=0\nPath=${custom}/\n`,
    );
    expect(await names({ HOME: home })).toEqual([{ name: "Firefox (custom-profile)", dir: custom }]);
  });

  test("finds nothing without a home directory or off Linux", async () => {
    await mkdir(legacyChromium(), { recursive: true });
    expect(await names({})).toEqual([]);
    expect(await names({ HOME: home }, "darwin")).toEqual([]);
    expect(await names({ HOME: home }, "win32")).toEqual([]);
  });
});

const nss = (certutil: FakeCertutil, path: string) =>
  makeNssTrust({ processRunner: certutil.service, env: { HOME: home, PATH: path }, platform: "linux" });

const inspect = (certutil: FakeCertutil, path: string) =>
  Effect.runPromise(nss(certutil, path).inspect(rootA));

const CHROMIUM = { id: "nss", name: "Chrome and Chromium" };

describe("NSS trust", () => {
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
      await mkdir(legacyChromium(), { recursive: true });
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
    await mkdir(legacyChromium(), { recursive: true });
    const rows = await inspect(certutil, await onPath("certutil"));
    expect(rows.map(({ status }) => status)).toEqual([
      { ...CHROMIUM, location: legacyChromium(), state: "trusted" },
    ]);
  });

  test("a root present without TLS trust is reported and never overridden", async () => {
    const certutil = makeFakeCertutil({
      [legacyChromium()]: [{ nickname: "mkcert development CA 4096", trust: ",C,", pem: rootA }],
    });
    await mkdir(legacyChromium(), { recursive: true });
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
          "In Chrome or Chromium's certificate settings, trust the local CA to identify websites, then run `lando doctor`.",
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
    await mkdir(legacyChromium(), { recursive: true });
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
      cmd: join(path, "certutil"),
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
        detail: "Restart Chrome or Chromium to use it.",
      },
      { id: "nss", name: "Firefox (default)", location: profile, state: "trusted" },
    ]);
  });

  test("a failed write leaves the database untrusted with certutil's error", async () => {
    await mkdir(legacyChromium(), { recursive: true });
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
          "Close Chrome or Chromium if it reports the database is locked, then run `lando setup` again.",
      },
    ]);
  });

  test("a database too large to search fully is unknown and never written", async () => {
    // Given: 21 TLS-trusted foreign roots listed before the local CA, one past the search cap
    await mkdir(legacyChromium(), { recursive: true });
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
          "Check whether Chrome or Chromium's certificate settings trust the local CA, then run `lando doctor`.",
      },
    ]);
    expect(certutil.calls().filter(({ args }) => args[0] === "-A")).toEqual([]);
  });

  test("a database certutil cannot read is unknown", async () => {
    await mkdir(legacyChromium(), { recursive: true });
    const certutil = makeFakeCertutil({});
    const [row] = await inspect(certutil, await onPath("certutil"));
    expect(row?.status).toMatchObject({ state: "unknown", reason: "inspection-failed" });
    expect(row?.status.detail).toContain("SEC_ERROR_BAD_DATABASE");
  });

  test("planToolInstall offers certutil when only an XDG Firefox profile exists", async () => {
    await writeFirefoxRoot(xdgFirefoxDir(), [{ name: "default-release", path: "xyz.default-release" }]);
    const certutil = makeFakeCertutil();
    const trust = makeNssTrust({
      processRunner: certutil.service,
      env: { HOME: home, PATH: await onPath("apt") },
      platform: "linux",
      exists: (path) => path === "/usr/bin/apt-get",
    });
    const proposals = await Effect.runPromise(trust.planToolInstall());
    expect(proposals.map(({ change }) => change.id)).toEqual([INSTALL_NSS_CERTUTIL]);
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
