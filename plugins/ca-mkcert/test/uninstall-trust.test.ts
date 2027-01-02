import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
  HostChangeId,
  type HostChangeReceipt,
  type HostPlatform,
  type HostUninstallStep,
} from "@lando/sdk/schema";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { Effect } from "effect";

import { mkcertCaRoot } from "../src/caroot-location.ts";
import { discoverNssDatabases } from "../src/nss-databases.ts";
import {
  LOCAL_CA_MAINTAINER_ID,
  type LocalCaHostAccess,
  makeLocalCaHostMaintainer,
  quote,
} from "../src/uninstall-trust.ts";
import { CHROMIUM_SANDBOXES, GECKO_FORKS } from "./support/nss-browser-paths.ts";

// rootA's serial is 0x1000: mkcert names its entries after the decimal form.
const NICKNAME = "mkcert development CA 4096";
const SHA1 = "6BDF0095A4C98D80C015A3E24146B22DFF0DBBCA";
const SHA256 =
  "D4:AB:14:F1:74:9F:27:BC:35:6B:71:25:D2:82:A1:DA:64:33:09:56:77:54:8F:3C:F9:05:3E:C4:42:FA:C7:40";

/** certutil never opens the browser's own directory: NSS loads the modules its `pkcs11.txt` names. */
const removal = (db: string): string =>
  `\`(db=$(mktemp -d) && trap 'rm -r "$db"' EXIT && ln -s ${quote(`${db}/cert9.db`)} ${quote(`${db}/key4.db`)} "$db" && certutil -D -d "sql:$db" -n '${NICKNAME}')\``;

describe("mkcert CAROOT resolution", () => {
  test.each<[string, HostPlatform, Record<string, string>, string | undefined]>([
    ["CAROOT wins everywhere", "win32", { CAROOT: "/ca", LOCALAPPDATA: "C:\\L" }, "/ca"],
    ["empty CAROOT is unset", "linux", { CAROOT: "", HOME: "/h" }, "/h/.local/share/mkcert"],
    [
      "windows uses LOCALAPPDATA, never XDG",
      "win32",
      { LOCALAPPDATA: "C:\\L", XDG_DATA_HOME: "/x" },
      "C:\\L\\mkcert",
    ],
    ["windows without LOCALAPPDATA has none", "win32", { HOME: "/h" }, undefined],
    ["XDG_DATA_HOME beats the darwin default", "darwin", { XDG_DATA_HOME: "/x", HOME: "/h" }, "/x/mkcert"],
    ["darwin default", "darwin", { HOME: "/h" }, "/h/Library/Application Support/mkcert"],
    ["linux default", "linux", { HOME: "/h" }, "/h/.local/share/mkcert"],
    ["wsl resolves like linux", "wsl", { XDG_DATA_HOME: "/x" }, "/x/mkcert"],
    ["no HOME has none", "linux", {}, undefined],
  ])("%s", (_name, platform, env, expected) => {
    expect(mkcertCaRoot(platform, env)).toBe(expected);
  });
});

describe("local CA uninstall step", () => {
  let dir: string;
  let caroot: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lando-local-ca-uninstall-"));
    caroot = join(dir, "mkcert");
    await mkdir(caroot);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const plan = async (platform: HostPlatform, access: Partial<LocalCaHostAccess>) => {
    const maintainer = makeLocalCaHostMaintainer({ exists: () => false, listDirs: () => [], ...access });
    expect(maintainer.id).toBe(LOCAL_CA_MAINTAINER_ID);
    const steps = await Effect.runPromise(
      maintainer.uninstall?.plan({ platform, userDataRoot: dir, receipts: [] }) ?? Effect.die("no uninstall"),
    );
    expect(steps).toHaveLength(1);
    return steps[0] as HostUninstallStep;
  };

  test("is skipped when CAROOT holds no root", async () => {
    const step = await plan("linux", { env: { CAROOT: caroot } });
    expect(step).toMatchObject({ id: "trust", status: "skipped", target: caroot });
    expect(step.preserveOnKeepData).toBeUndefined();
  });

  test("linux names the anchor setup wrote under Lando's fixed name", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const anchor = "/etc/pki/ca-trust/source/anchors/lando-local-ca.pem";
    const step = await plan("linux", {
      env: { CAROOT: caroot, PATH: "" },
      exists: (path) => path === anchor,
    });
    expect(step.detail).toContain(`\`sudo rm -f ${anchor} && sudo /usr/bin/update-ca-trust extract\``);
  });

  test("linux names the anchor files, NSS databases and Homebrew bundles that exist", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const prefix = join(dir, "brew");
    await mkdir(join(prefix, "opt", "ca-certificates"), { recursive: true });
    const home = "/home/u";
    const firefox = `${home}/.mozilla/firefox`;
    const present = new Set([
      `/usr/local/share/ca-certificates/${NICKNAME.replaceAll(" ", "_")}.crt`,
      `${home}/.pki/nssdb/cert9.db`,
      `${firefox}/abc.default/cert9.db`,
    ]);
    const step = await plan("linux", {
      env: { CAROOT: caroot, HOME: home, HOMEBREW_PREFIX: prefix, PATH: "" },
      exists: (path) => present.has(path),
      listDirs: (path) => (path === firefox ? ["abc.default", "no-db"] : []),
    });

    expect(step).toMatchObject({
      status: "manual",
      target: caroot,
      destructive: false,
    });
    // Advisory: the step removes nothing, so keep-data has nothing to preserve.
    expect(step.preserveOnKeepData).toBeUndefined();
    expect(step.detail).toContain(SHA256);
    expect(step.detail).toContain(
      "`sudo rm -f /usr/local/share/ca-certificates/mkcert_development_CA_4096.crt && sudo /usr/sbin/update-ca-certificates`",
    );
    expect(step.detail).not.toContain("/etc/pki/ca-trust/source/anchors");
    expect(step.detail).not.toContain("ca-certificates/lando-local-ca.crt");
    expect(step.detail).toContain(removal(`${home}/.pki/nssdb`));
    expect(step.detail).toContain(removal(`${firefox}/abc.default`));
    expect(step.detail).not.toContain("no-db");
    expect(step.detail).toContain(`\`${prefix}/bin/brew postinstall ca-certificates\``);
    expect(step.detail).not.toContain("certutil.exe");
    expect(step.detail).toContain(`delete ${caroot},`);
    expect(step.detail).not.toContain("\n");
  });

  const linkDir = (target: string, link: string): Promise<void> =>
    symlink(target, link, process.platform === "win32" ? "junction" : "dir");

  const realHomeAccess = (home: string): Pick<LocalCaHostAccess, "exists" | "listDirs"> => ({
    exists: (path) =>
      (path === home || path.startsWith(`${home}/`) || path.startsWith(`${home}\\`)) && existsSync(path),
    listDirs: (path) => {
      try {
        return readdirSync(path, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name);
      } catch {
        return [];
      }
    },
  });

  test("linux names both Firefox profile roots when one profiles.ini is missing or malformed", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const home = join(dir, "home");
    const mozillaDir = join(home, ".mozilla", "firefox", "abc.default");
    const xdgDir = join(home, ".config", "mozilla", "firefox", "xyz.default");
    await mkdir(mozillaDir, { recursive: true });
    await mkdir(xdgDir, { recursive: true });
    await writeFile(join(mozillaDir, "cert9.db"), "");
    await writeFile(join(xdgDir, "cert9.db"), "");
    await writeFile(join(home, ".config", "mozilla", "firefox", "profiles.ini"), "not a profiles.ini");
    const step = await plan("linux", {
      env: { CAROOT: caroot, HOME: home, PATH: "" },
      ...realHomeAccess(home),
    });
    expect(step.detail).toContain(removal(posix.join(home, ".mozilla", "firefox", "abc.default")));
    expect(step.detail).toContain(removal(posix.join(home, ".config", "mozilla", "firefox", "xyz.default")));
  });

  test("linux uses custom in-scope XDG_CONFIG_HOME, falls back on non-posix values, and skips out-of-scope XDG roots", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const home = "/home/u";
    const inScopeRoot = `${home}/xdg-config/mozilla/firefox`;
    const inScopeProfile = `${inScopeRoot}/xyz.default`;
    const inScopeStep = await plan("linux", {
      env: { CAROOT: caroot, HOME: home, XDG_CONFIG_HOME: `${home}/xdg-config/`, PATH: "" },
      exists: (path) => path === `${inScopeProfile}/cert9.db`,
      listDirs: (path) => (path === inScopeRoot ? ["xyz.default"] : []),
    });
    expect(inScopeStep.detail).toContain(removal(inScopeProfile));

    const defaultRoot = `${home}/.config/mozilla/firefox`;
    const defaultProfile = `${defaultRoot}/fallback.default`;
    for (const ignored of ["", "relative", "\\xdg", "C:\\xdg"]) {
      const fallbackStep = await plan("linux", {
        env: { CAROOT: caroot, HOME: home, XDG_CONFIG_HOME: ignored, PATH: "" },
        exists: (path) => path === `${defaultProfile}/cert9.db`,
        listDirs: (path) => (path === defaultRoot ? ["fallback.default"] : []),
      });
      expect(fallbackStep.detail).toContain(removal(defaultProfile));
    }

    for (const badXdg of ["/etc/xdg", "/tmp/outside", `${home}/.var/app/org.example.Other/config`]) {
      const badRoot = `${badXdg}/mozilla/firefox`;
      const badStep = await plan("linux", {
        env: { CAROOT: caroot, HOME: home, XDG_CONFIG_HOME: badXdg, PATH: "" },
        exists: (path) => path === `${badRoot}/bad.default/cert9.db`,
        listDirs: (path) => (path === badRoot ? ["bad.default"] : []),
      });
      expect(badStep.detail).not.toContain(badXdg);
      expect(badStep.detail).not.toContain("sudo certutil");
    }
  });

  test("linux deduplicates symlinked Firefox roots and skips an XDG root linking outside scope", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const home = join(dir, "home");
    const mozillaRoot = join(home, ".mozilla", "firefox");
    const mozillaProfile = join(mozillaRoot, "abc.default");
    const xdgRoot = join(home, ".config", "mozilla", "firefox");
    await mkdir(mozillaProfile, { recursive: true });
    await writeFile(join(mozillaProfile, "cert9.db"), "");
    await writeFile(
      join(mozillaRoot, "profiles.ini"),
      `[Profile0]\nName=default\nIsRelative=0\nPath=${mozillaProfile}/\n`,
    );
    await mkdir(join(home, ".config", "mozilla"), { recursive: true });
    await linkDir(mozillaRoot, xdgRoot);

    const access = realHomeAccess(home);
    const linked = await plan("linux", { env: { CAROOT: caroot, HOME: home, PATH: "" }, ...access });
    expect(linked.detail?.match(/certutil -D/gu)).toHaveLength(1);
    expect(linked.detail).toContain(removal(posix.join(home, ".mozilla", "firefox", "abc.default")));

    // XDG root linking to ~/snap emits only the Snap path once, not the XDG alias.
    const snapRoot = join(home, "snap", "firefox", "common", ".mozilla", "firefox");
    const snapProfile = join(snapRoot, "s.default");
    await mkdir(snapProfile, { recursive: true });
    await writeFile(join(snapProfile, "cert9.db"), "");
    await rm(xdgRoot, { recursive: true, force: true });
    await linkDir(snapRoot, xdgRoot);
    const snapped = await plan("linux", { env: { CAROOT: caroot, HOME: home, PATH: "" }, ...access });
    expect(snapped.detail?.match(/certutil -D/gu)).toHaveLength(2);
    expect(snapped.detail).not.toContain(".config/mozilla/firefox");
    expect(snapped.detail).toContain("snap/firefox/common/.mozilla/firefox/s.default");
  });

  test.skipIf(process.platform === "win32")(
    "linux scans XDG Firefox profiles when HOME is a symlink and XDG_CONFIG_HOME uses the real path",
    async () => {
      await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
      const realHome = join(dir, "var-home");
      const homeLink = join(dir, "home-link");
      const xdgProfile = join(realHome, ".config", "mozilla", "firefox", "xyz.default");
      await mkdir(xdgProfile, { recursive: true });
      await writeFile(join(xdgProfile, "cert9.db"), "");
      await linkDir(realHome, homeLink);
      const step = await plan("linux", {
        env: { CAROOT: caroot, HOME: homeLink, XDG_CONFIG_HOME: join(realHome, ".config"), PATH: "" },
        ...realHomeAccess(realHome),
      });
      expect(step.detail).toContain(
        removal(posix.join(realHome, ".config", "mozilla", "firefox", "xyz.default")),
      );
    },
  );

  test("linux uninstall scopes symlinks on native and sandbox roots and includes Profile Groups profiles", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const home = join(dir, "home");

    // ~/.mozilla/firefox symlinked to Snap Firefox -> emitted once under Snap path, not ~/.mozilla.
    const snapRoot = join(home, "snap", "firefox", "common", ".mozilla", "firefox");
    const snapProfile = join(snapRoot, "s.default");
    await mkdir(snapProfile, { recursive: true });
    await writeFile(join(snapProfile, "cert9.db"), "");
    await mkdir(join(home, ".mozilla"), { recursive: true });
    await linkDir(snapRoot, join(home, ".mozilla", "firefox"));

    // Widened sandbox root (~/snap/chromium -> ~/other) is rejected.
    const otherChromium = join(home, "other-chromium", "current", ".pki", "nssdb");
    await mkdir(otherChromium, { recursive: true });
    await writeFile(join(otherChromium, "cert9.db"), "");
    await linkDir(join(home, "other-chromium"), join(home, "snap", "chromium"));

    // Firefox Profile Groups nested profile under XDG root is included via discoverNssDatabases.
    const xdgRoot = join(home, ".config", "mozilla", "firefox");
    const nestedProfile = join(xdgRoot, "Profiles", "nested.work");
    await mkdir(nestedProfile, { recursive: true });
    await writeFile(join(nestedProfile, "cert9.db"), "");
    await writeFile(join(xdgRoot, "profiles.ini"), "[Profile0]\nName=seed\nStoreID=g1\n");
    const groupsDir = join(xdgRoot, "Profile Groups");
    await mkdir(groupsDir, { recursive: true });
    const db = new Database(join(groupsDir, "g1.sqlite"));
    db.run('CREATE TABLE "Profiles" (id INTEGER PRIMARY KEY, path TEXT NOT NULL, name TEXT NOT NULL)');
    db.run('INSERT INTO "Profiles" (path, name) VALUES (?1, ?2)', ["Profiles/nested.work", "Work"]);
    db.close();

    const step = await plan("linux", {
      env: { CAROOT: caroot, HOME: home, PATH: "" },
      ...realHomeAccess(home),
    });
    expect(step.detail?.match(/certutil -D/gu)).toHaveLength(2);
    expect(step.detail).toContain("snap/firefox/common/.mozilla/firefox/s.default");
    expect(step.detail).not.toContain(`${posix.join(home, ".mozilla", "firefox")}/`);
    expect(step.detail).not.toContain("snap/chromium");
    expect(step.detail).toContain(join("Profiles", "nested.work"));
  });

  test.skipIf(process.platform === "win32")(
    "linux uninstall skips a sandboxed database whose files link outside the sandbox",
    async () => {
      await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
      const home = join(dir, "home");
      const native = join(home, ".pki", "nssdb");
      const brave = join(home, "snap", "brave", "current", ".pki", "nssdb");
      const zen = join(home, ".var", "app", "app.zen_browser.zen", ".zen", "orphan.default");
      for (const db of [native, brave, zen]) await mkdir(db, { recursive: true });
      for (const file of ["cert9.db", "key4.db"]) await writeFile(join(native, file), "");
      await symlink(join(native, "cert9.db"), join(brave, "cert9.db"));
      await writeFile(join(zen, "cert9.db"), "");
      await symlink(join(home, "absent.db"), join(zen, "key4.db"));

      const step = await plan("linux", {
        env: { CAROOT: caroot, HOME: home, PATH: "" },
        ...realHomeAccess(home),
      });

      expect(step.detail?.match(/certutil -D/gu)).toHaveLength(1);
      expect(step.detail).toContain(removal(native));
    },
  );

  test("linux uninstall keeps sudo when ~/.pki/nssdb symlinks to /etc/pki/nssdb", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const home = join(dir, "home");
    const etcDir = join(dir, "etc-target");
    await mkdir(etcDir, { recursive: true });
    await writeFile(join(etcDir, "cert9.db"), "");
    await mkdir(join(home, ".pki"), { recursive: true });
    await linkDir(etcDir, join(home, ".pki", "nssdb"));

    const homeAccess = realHomeAccess(home);
    const step = await plan("linux", {
      env: { CAROOT: caroot, HOME: home, PATH: "" },
      exists: (path) => path === "/etc/pki/nssdb/cert9.db" || homeAccess.exists(path),
      listDirs: homeAccess.listDirs,
    });
    expect(step.detail).not.toContain(".pki/nssdb");
    expect(step.detail).toContain(`\`sudo certutil -D -d sql:/etc/pki/nssdb -n '${NICKNAME}'\``);
  });

  test("linux names Snap and Flatpak Firefox and Chromium/Chrome databases", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const home = "/home/u";
    const snapChromiumXdg = `${home}/snap/chromium/current/.local/share/pki/nssdb`;
    const fpChromium = `${home}/.var/app/org.chromium.Chromium/data/pki/nssdb`;
    const fpChrome = `${home}/.var/app/com.google.Chrome/.pki/nssdb`;
    const snapFfXdgRoot = `${home}/snap/firefox/common/.config/mozilla/firefox`;
    const fpFfLegacyRoot = `${home}/.var/app/org.mozilla.firefox/.mozilla/firefox`;
    const fpFfXdgRoot = `${home}/.var/app/org.mozilla.firefox/config/mozilla/firefox`;
    const present = new Set([
      `${snapChromiumXdg}/cert9.db`,
      `${fpChromium}/cert9.db`,
      `${fpChrome}/cert9.db`,
      `${snapFfXdgRoot}/s1.default/cert9.db`,
      `${fpFfLegacyRoot}/f1.default/cert9.db`,
      `${fpFfXdgRoot}/f2.default/cert9.db`,
    ]);
    const step = await plan("linux", {
      env: { CAROOT: caroot, HOME: home, PATH: "" },
      exists: (path) => present.has(path),
      listDirs: (path) =>
        path === snapFfXdgRoot
          ? ["s1.default"]
          : path === fpFfLegacyRoot
            ? ["f1.default"]
            : path === fpFfXdgRoot
              ? ["f2.default"]
              : [],
    });
    for (const db of [
      snapChromiumXdg,
      fpChromium,
      fpChrome,
      `${snapFfXdgRoot}/s1.default`,
      `${fpFfLegacyRoot}/f1.default`,
      `${fpFfXdgRoot}/f2.default`,
    ]) {
      expect(step.detail).toContain(removal(db));
    }
  });

  test("linux uninstall lists the same Gecko databases as discovery, including profiles without profiles.ini", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const home = join(dir, "home");
    const xdgConfig = join(home, "xdg-config");
    const browsers = [
      {
        name: "Firefox",
        legacy: ".mozilla/firefox",
        xdg: "mozilla/firefox",
        flatpakLegacy: ".var/app/org.mozilla.firefox/.mozilla/firefox",
        flatpakXdg: ".var/app/org.mozilla.firefox/config/mozilla/firefox",
      },
      ...GECKO_FORKS,
    ];
    const discovered: string[] = [];
    const unregistered: string[] = [];
    const addPair = async (root: string) => {
      const registered = join(root, "registered.default");
      const extra = join(root, "orphan.default");
      await mkdir(registered, { recursive: true });
      await mkdir(extra, { recursive: true });
      await writeFile(join(registered, "cert9.db"), "");
      await writeFile(join(extra, "cert9.db"), "");
      await writeFile(
        join(root, "profiles.ini"),
        "[Profile0]\nName=registered\nIsRelative=1\nPath=registered.default\n",
      );
      discovered.push(registered);
      unregistered.push(extra);
    };
    for (const browser of browsers) {
      await addPair(join(home, browser.legacy));
      if (browser.xdg !== undefined) {
        await addPair(join(xdgConfig, browser.xdg));
      }
      await addPair(join(home, browser.flatpakLegacy));
      if (browser.flatpakXdg !== undefined) {
        await addPair(join(home, browser.flatpakXdg));
      }
    }
    const env = { CAROOT: caroot, HOME: home, XDG_CONFIG_HOME: xdgConfig, PATH: "" };
    const found = await discoverNssDatabases(env, "linux");
    const normalize = (dir: string) => posix.join(dir, ".");
    const foundDirs = found.map(({ dir }) => normalize(dir)).sort();
    expect(foundDirs).toEqual(discovered.map(normalize).sort());
    expect(new Set(found.map(({ browser }) => browser))).toEqual(new Set(browsers.map(({ name }) => name)));
    const step = await plan("linux", { env, ...realHomeAccess(home) });
    expect(step.status).toBe("manual");
    for (const db of [...discovered, ...unregistered]) expect(step.detail).toContain(removal(db));
  });

  test.each(CHROMIUM_SANDBOXES)(
    "linux uninstall lists both $name databases when both exist",
    async (entry) => {
      await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
      const home = "/home/u";
      const databases = [entry.legacy, entry.fallback].map((location) => posix.join(home, location));
      const present = new Set(databases.map((db) => `${db}/cert9.db`));
      const step = await plan("linux", {
        env: { CAROOT: caroot, HOME: home, PATH: "" },
        exists: (path) => present.has(path),
      });
      for (const db of databases) {
        expect(step.detail).toContain(removal(db));
      }
    },
  );

  test("linux also names the browser databases Lando's setup writes, such as Chromium's XDG database", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const home = join(dir, "home");
    const xdg = join(home, ".local", "share", "pki", "nssdb");
    await mkdir(xdg, { recursive: true });
    await writeFile(join(xdg, "cert9.db"), "");
    const step = await plan("linux", { env: { CAROOT: caroot, HOME: home, PATH: "" } });
    expect(step.detail).toContain(removal(xdg));
  });

  test("wsl adds the Windows store removal", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const step = await plan("wsl", { env: { CAROOT: caroot, PATH: "" } });
    expect(step.detail).toContain(`\`certutil.exe -user -delstore Root ${SHA1}\``);
    expect(step.detail).toContain(`\`certutil.exe -delstore Root ${SHA1}\``);
  });

  test("darwin removes the trust setting and the System keychain entry", async () => {
    const support = join(dir, "Application Support", "mkcert");
    await mkdir(support, { recursive: true });
    await writeFile(join(support, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const step = await plan("darwin", { env: { CAROOT: support, PATH: "" } });
    expect(step.detail).toContain(`\`sudo security remove-trusted-cert -d '${support}/rootCA.pem'\``);
    expect(step.detail).toContain(
      `\`sudo security delete-certificate -Z ${SHA1} /Library/Keychains/System.keychain\``,
    );
  });

  test("windows deletes from the user Root store by SHA-1 and never lists Linux NSS databases", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const step = await plan("win32", {
      env: { CAROOT: caroot, HOME: "/home/u" },
      exists: () => true,
      listDirs: () => ["abc.default"],
    });
    expect(step.detail).toContain(`\`certutil -user -delstore Root ${SHA1}\``);
    expect(step.detail).toContain(`\`certutil -delstore Root ${SHA1}\``);
    expect(step.detail).not.toContain("certutil -D");
    expect(step.detail).not.toContain("sudo");
  });

  describe("legacy Java keystore", () => {
    const keytoolDelete = (keytool: string, keystore: string) =>
      `${keytool} -delete -alias '${NICKNAME}' -keystore ${keystore} -storepass changeit`;

    test.each<[string, Record<string, string>, ReadonlyArray<string>, string]>([
      [
        "a root-owned JDK needs sudo",
        { JAVA_HOME: "/usr/lib/jvm/java-17", HOME: "/home/u" },
        ["/usr/lib/jvm/java-17/lib/security/cacerts"],
        `sudo ${keytoolDelete("/usr/lib/jvm/java-17/bin/keytool", "/usr/lib/jvm/java-17/lib/security/cacerts")}`,
      ],
      [
        "a JDK under HOME does not",
        { JAVA_HOME: "/home/u/jdk", HOME: "/home/u" },
        ["/home/u/jdk/lib/security/cacerts"],
        keytoolDelete("/home/u/jdk/bin/keytool", "/home/u/jdk/lib/security/cacerts"),
      ],
      [
        "the JDK 8 jre keystore wins like mkcert",
        { JAVA_HOME: "/home/u/jdk8", HOME: "/home/u" },
        ["/home/u/jdk8/lib/security/cacerts", "/home/u/jdk8/jre/lib/security/cacerts"],
        keytoolDelete("/home/u/jdk8/bin/keytool", "/home/u/jdk8/jre/lib/security/cacerts"),
      ],
    ])("%s", async (_name, env, keystores, command) => {
      await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
      const present = new Set(keystores);
      const step = await plan("linux", {
        env: { CAROOT: caroot, PATH: "", ...env },
        exists: (path) => present.has(path),
      });
      expect(step.detail).toContain(`Run \`${command}\`.`);
    });

    test("windows quotes keytool paths and the alias for cmd", async () => {
      await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
      const javaHome = "C:\\Program Files\\Java\\jdk-17";
      const step = await plan("win32", {
        env: { CAROOT: caroot, JAVA_HOME: javaHome },
        exists: (path) => path === `${javaHome}\\lib\\security\\cacerts`,
      });
      expect(step.detail).toContain(
        `\`"${javaHome}\\bin\\keytool.exe" -delete -alias "${NICKNAME}" -keystore "${javaHome}\\lib\\security\\cacerts" -storepass changeit\``,
      );
    });

    test.each<[string, Record<string, string>]>([
      ["JAVA_HOME is unset", {}],
      ["JAVA_HOME has no keystore", { JAVA_HOME: "/usr/lib/jvm/none" }],
    ])("is omitted when %s", async (_name, env) => {
      await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
      const step = await plan("linux", { env: { CAROOT: caroot, PATH: "", ...env } });
      expect(step.detail).not.toContain("keytool");
    });
  });

  test("execute reports the planned manual detail", async () => {
    await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const maintainer = makeLocalCaHostMaintainer({ env: { CAROOT: caroot } });
    const step = await plan("win32", { env: { CAROOT: caroot } });
    const outcome = await Effect.runPromise(
      maintainer.uninstall?.execute({ platform: "win32", userDataRoot: dir, receipts: [], step }) ??
        Effect.die("no uninstall"),
    );
    expect(outcome).toEqual({ outcome: "manual", detail: step.detail });
  });

  describe("the anchor setup recorded", () => {
    const anchor = "/usr/local/share/ca-certificates/lando-local-ca.crt";
    const digest = createHash("sha256").update(TEST_CERTIFICATES.rootA).digest("hex");
    const receipt: HostChangeReceipt = {
      id: HostChangeId.make("ca-mkcert:trust-system-store"),
      owner: "@lando/ca-mkcert",
      summary: "Trust Lando's local CA in the system store",
      phase: "applied",
      startedAt: "2026-11-26T00:00:00.000Z",
      facts: { anchor, sha256: digest },
      undo: {
        _tag: "steps",
        consent: "separate",
        summary: "Remove Lando's local CA from the system store",
        steps: [
          {
            id: "remove-anchor",
            summary: "remove",
            argv: ["/usr/bin/rm", "-f", "--", anchor],
            privileged: true,
            when: "always",
          },
          {
            id: "refresh",
            summary: "refresh",
            argv: ["/usr/sbin/update-ca-certificates"],
            privileged: true,
            when: "always",
          },
        ],
      },
    };
    const planWith = async (installed: string | undefined) => {
      await writeFile(join(caroot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
      const maintainer = makeLocalCaHostMaintainer({
        env: { CAROOT: caroot, PATH: "" },
        exists: (path) => path === anchor && installed !== undefined,
        readText: (path) =>
          path === anchor ? installed : path.endsWith("rootCA.pem") ? TEST_CERTIFICATES.rootA : undefined,
        listDirs: () => [],
      });
      const input = { platform: "linux", userDataRoot: dir, receipts: [receipt] } as const;
      const steps = await Effect.runPromise(maintainer.uninstall?.plan(input) ?? Effect.die("no uninstall"));
      return { maintainer, input, steps };
    };

    test("is undone with --undo only while the installed anchor is the certificate setup recorded", async () => {
      const { maintainer, input, steps } = await planWith(TEST_CERTIFICATES.rootA);
      const [step] = steps;
      if (step === undefined) throw new Error("expected the anchor step");
      const ran: string[] = [];

      const outcome = await Effect.runPromise(
        maintainer.uninstall?.execute({
          ...input,
          step,
          run: {
            run: (id) =>
              Effect.sync(() => {
                ran.push(id);
                return { exitCode: 0, stdout: "", stderr: "" };
              }),
          },
        }) ?? Effect.die("no uninstall"),
      );

      expect(steps.map(({ id, status }) => [id, status])).toEqual([
        ["trust-system-store", "owned"],
        ["trust", "manual"],
      ]);
      expect(step).toMatchObject({
        receiptId: receipt.id,
        // The apps --keep-data leaves in place still serve HTTPS through this trust.
        preserveOnKeepData: true,
        change: { consent: "separate" },
      });
      expect(step.detail).toContain("lando setup");
      expect(ran).toEqual(["remove-anchor", "refresh"]);
      expect(outcome.outcome).toBe("completed");
    });

    test.each([
      ["an anchor that holds another certificate", TEST_CERTIFICATES.rootB, "manual"],
      ["an anchor already removed", undefined, "skipped"],
    ] as const)("leaves %s alone", async (_name, installed, status) => {
      const { steps } = await planWith(installed);

      expect(steps[0]).toMatchObject({ id: "trust-system-store", status });
      expect(steps[0]?.change).toBeUndefined();
      if (status === "manual") expect(steps[0]?.detail).toContain(`\`sudo /usr/bin/rm -f -- ${anchor}\``);
    });
  });
});
