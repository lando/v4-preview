import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import {
  MANAGED_SCOPE_SH_BIN,
  MANAGED_SOCKET_PATH_MAX_BYTES,
  isManagedPodmanLaunchStage,
  isManagedPodmanSocketArg,
  managedLaunchStatePath,
  managedPodmanChildEnv,
  managedPodmanGlobalArgs,
  managedPodmanOverlayEnv,
  managedPodmanScopeArgv,
  managedPodmanScopeLauncherEnv,
  managedPodmanSocketUrl,
  managedPodmanVersionProbeEnv,
  managedSocketPathByteLength,
  privateRuntimeDirName,
  withoutPodmanRedirectsDefined,
} from "../src/podman/managed-invocation.ts";
import {
  isManagedPodmanSocketArg as leafIsManagedPodmanSocketArg,
  managedPodmanSocketUrl as leafManagedPodmanSocketUrl,
} from "../src/podman/socket-url.ts";

describe("managedPodmanGlobalArgs", () => {
  test("emits --root, --runroot, --config in order; optional storage-opt last", () => {
    expect(
      managedPodmanGlobalArgs({
        runtimeStorageDir: "/data/runtime/storage",
        runtimeRunDir: "/data/runtime/run",
        runtimeConfigDir: "/data/runtime/config",
      }),
    ).toEqual([
      "--root",
      "/data/runtime/storage",
      "--runroot",
      "/data/runtime/run",
      "--config",
      "/data/runtime/config",
    ]);
    expect(
      managedPodmanGlobalArgs({
        runtimeStorageDir: "/s",
        runtimeRunDir: "/r",
        runtimeConfigDir: "/c",
        runtimeBinDir: "/b",
      }),
    ).toEqual([
      "--root",
      "/s",
      "--runroot",
      "/r",
      "--config",
      "/c",
      "--storage-opt",
      "overlay.mount_program=/b/fuse-overlayfs",
    ]);
  });
});

describe("managedPodmanOverlayEnv and child env", () => {
  test("overlay identity + child allowlist; hostile redirects dropped; overlay wins", () => {
    const overlay = managedPodmanOverlayEnv({
      runtimeConfigDir: "/cfg",
      runtimeBinDir: "/bin",
      privateRuntimeDir: "/run/user/1000/lando-abc",
      hostPath: "/usr/bin",
    });
    expect(overlay).toMatchObject({
      CONTAINERS_CONF: "/cfg/containers.conf",
      CONTAINERS_REGISTRIES_CONF: "/cfg/registries.conf",
      XDG_CONFIG_HOME: "/cfg",
      DISABLE_HC_SYSTEMD: "true",
      LANDO_MANAGED_CONFIG_REVISION: "2-native-init",
      XDG_RUNTIME_DIR: "/run/user/1000/lando-abc",
    });
    expect(overlay.PATH?.startsWith("/bin")).toBe(true);
    expect(overlay.PATH?.endsWith("/usr/bin")).toBe(true);
    // The scheduler opt-in is launch identity: absent unless the installed runtime ships it.
    expect(overlay.PODMAN_SERVICE_HEALTHCHECKS).toBeUndefined();
    expect(
      managedPodmanOverlayEnv({ runtimeConfigDir: "/cfg", serviceHealthchecks: true })
        .PODMAN_SERVICE_HEALTHCHECKS,
    ).toBe("1");

    const host = {
      HOME: "/home/me",
      USER: "me",
      LOGNAME: "me",
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
      LC_TIME: "C",
      TZ: "UTC",
      TMPDIR: "/tmp",
      HTTP_PROXY: "http://proxy:8080",
      https_proxy: "http://proxy:8443",
      NO_PROXY: "localhost",
      ALL_PROXY: "socks5://proxy:1080",
      SSL_CERT_FILE: "/certs/ca.pem",
      SSL_CERT_DIR: "/certs",
      REGISTRY_AUTH_FILE: "/auth.json",
      DOCKER_CONFIG: "/docker",
      PATH: "/should-not-win",
      CONTAINER_HOST: "unix:///hostile.sock",
      CONTAINERS_CONF_OVERRIDE: "/evil.conf",
      _PODMAN_PAUSE: "1",
      STORAGE_OPTS: "evil=1",
      SECRET_TOKEN: "nope",
      XDG_RUNTIME_DIR: "/host-runtime",
    };
    const child = managedPodmanChildEnv(overlay, host);
    expect(child.HOME).toBe("/home/me");
    expect(child.HTTP_PROXY).toBe("http://proxy:8080");
    expect(child.LC_ALL).toBe("C");
    expect(child.SSL_CERT_FILE).toBe("/certs/ca.pem");
    expect(child.XDG_RUNTIME_DIR).toBe("/run/user/1000/lando-abc");
    expect(child.CONTAINER_HOST).toBeUndefined();
    expect(child.CONTAINERS_CONF_OVERRIDE).toBeUndefined();
    expect(child._PODMAN_PAUSE).toBeUndefined();
    expect(child.STORAGE_OPTS).toBeUndefined();
    expect(child.SECRET_TOKEN).toBeUndefined();

    const identity = { ...overlay };
    const child2 = managedPodmanChildEnv(overlay, {
      ...host,
      LANG: "fr_FR.UTF-8",
      HTTP_PROXY: "http://other:1",
    });
    expect(Object.fromEntries(Object.keys(identity).map((k) => [k, child2[k]]))).toEqual(identity);
  });
});

describe("managedPodmanVersionProbeEnv", () => {
  test("isolates home, temp, XDG, and containers config while preserving allowlisted host vars", () => {
    const probeDir = "/tmp/lando-probe-123";
    const runtimeBinDir = "/data/runtime/bin";
    const env = managedPodmanVersionProbeEnv(
      { probeDir, runtimeBinDir, hostPath: "/usr/bin:/bin" },
      {
        HOME: "/home/host",
        TMPDIR: "/var/tmp/host",
        XDG_CONFIG_HOME: "/home/host/.config",
        XDG_DATA_HOME: "/home/host/.local/share",
        XDG_RUNTIME_DIR: "/run/user/1000",
        PATH: "/ignored/host/path",
        LANG: "en_US.UTF-8",
        LC_ALL: "C.UTF-8",
        TZ: "America/New_York",
        HTTP_PROXY: "http://proxy:8080",
        SSL_CERT_FILE: "/etc/ssl/certs/ca.pem",
        CONTAINER_HOST: "unix:///hostile.sock",
        CONTAINERS_CONF: "/host/containers.conf",
        CONTAINERS_CONF_OVERRIDE: "/host/override.conf",
        CONTAINERS_STORAGE_CONF: "/host/storage.conf",
        CONTAINERS_REGISTRIES_CONF: "/host/registries.conf",
        STORAGE_OPTS: "overlay.mount_program=/evil",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        LD_PRELOAD: "/evil.so",
        LD_LIBRARY_PATH: "/evil/lib",
        SECRET_TOKEN: "secret",
      },
    );

    expect(env).toEqual({
      HOME: probeDir,
      TMPDIR: probeDir,
      XDG_CONFIG_HOME: `${probeDir}/config`,
      XDG_DATA_HOME: `${probeDir}/data`,
      XDG_RUNTIME_DIR: probeDir,
      CONTAINERS_CONF: "/dev/null",
      CONTAINERS_STORAGE_CONF: "/dev/null",
      CONTAINERS_REGISTRIES_CONF: "/dev/null",
      PATH: `${runtimeBinDir}${delimiter}/usr/bin:/bin`,
      LANG: "en_US.UTF-8",
      LC_ALL: "C.UTF-8",
      TZ: "America/New_York",
      HTTP_PROXY: "http://proxy:8080",
      SSL_CERT_FILE: "/etc/ssl/certs/ca.pem",
    });

    expect(managedPodmanVersionProbeEnv({ probeDir, runtimeBinDir }, {}).PATH).toBe(runtimeBinDir);
    expect(managedPodmanVersionProbeEnv({ probeDir, runtimeBinDir, hostPath: "" }, {}).PATH).toBe(
      runtimeBinDir,
    );
  });
});

describe("managedPodmanSocketUrl and isManagedPodmanSocketArg", () => {
  test("re-exports the pure socket-url leaf helpers unchanged", () => {
    expect(managedPodmanSocketUrl).toBe(leafManagedPodmanSocketUrl);
    expect(isManagedPodmanSocketArg).toBe(leafIsManagedPodmanSocketArg);
  });

  test("percent-encodes non-pchar UTF-8 bytes without mangling RFC 3986 pchar, slashes, or drive colons", () => {
    expect(managedPodmanSocketUrl("/run/user/1000/podman.sock")).toBe("unix:///run/user/1000/podman.sock");
    expect(managedPodmanSocketUrl("/tmp/a%b/c%20d/podman.sock")).toBe(
      "unix:///tmp/a%25b/c%2520d/podman.sock",
    );
    expect(managedPodmanSocketUrl("/tmp/a#b/c?d/e f/podman.sock")).toBe(
      "unix:///tmp/a%23b/c%3Fd/e%20f/podman.sock",
    );
    expect(managedPodmanSocketUrl("/tmp/k=v/$dir/a-._~!$&'()*+,;=:@/podman.sock")).toBe(
      "unix:///tmp/k=v/$dir/a-._~!$&'()*+,;=:@/podman.sock",
    );
    expect(managedPodmanSocketUrl("/tmp/café/podman.sock")).toBe("unix:///tmp/caf%C3%A9/podman.sock");
    expect(managedPodmanSocketUrl("C:/Users/me/podman.sock")).toBe("unix://C:/Users/me/podman.sock");
    expect(managedPodmanSocketUrl('/tmp/a\\b"c<d>e`f{g}h|i^j[k]l\n\x7f/s')).toBe(
      "unix:///tmp/a%5Cb%22c%3Cd%3Ee%60f%7Bg%7Dh%7Ci%5Ej%5Bk%5Dl%0A%7F/s",
    );
  });

  test("matches both percent-encoded and legacy raw unix:// socket arguments", () => {
    const socketPath = "/tmp/my dir/café/100%#1/podman.sock";
    expect(isManagedPodmanSocketArg(managedPodmanSocketUrl(socketPath), socketPath)).toBe(true);
    expect(isManagedPodmanSocketArg(`unix://${socketPath}`, socketPath)).toBe(true);
    expect(isManagedPodmanSocketArg("unix:///tmp/other/podman.sock", socketPath)).toBe(false);
    expect(isManagedPodmanSocketArg(socketPath, socketPath)).toBe(false);
  });
});

describe("withoutPodmanRedirectsDefined", () => {
  test("strips machine/connection redirect and pause control vars", () => {
    const cleaned = withoutPodmanRedirectsDefined({
      HOME: "/h",
      CONTAINER_HOST: "unix:///x",
      CONTAINER_CONNECTION: "c",
      CONTAINER_SSHKEY: "k",
      CONTAINER_PASSPHRASE: "p",
      CONTAINER_PROXY: "proxy",
      PODMAN_CONNECTIONS_CONF: "conf",
      CONTAINERS_CONF_OVERRIDE: "o",
      _PODMAN_PAUSE: "1",
      PODMAN_NO_PAUSE_PROCESS: "1",
      _CONTAINERS_USERNS_CONFIGURED: "1",
      _CONTAINERS_ROOTLESS_UID: "0",
      _CONTAINERS_ROOTLESS_GID: "0",
      XDG_RUNTIME_DIR: "/run/user/1000",
    });
    expect(cleaned.HOME).toBe("/h");
    expect(cleaned.XDG_RUNTIME_DIR).toBe("/run/user/1000");
    expect(cleaned.CONTAINER_HOST).toBeUndefined();
    expect(cleaned._PODMAN_PAUSE).toBeUndefined();
    expect(cleaned._CONTAINERS_ROOTLESS_UID).toBeUndefined();
    expect(withoutPodmanRedirectsDefined({ A: "1", CONTAINER_HOST: "x", B: undefined })).toEqual({ A: "1" });
  });
});

describe("managed socket path byte limit", () => {
  test("counts UTF-8 bytes at the socket path limit, including multibyte", () => {
    const ascii107 = "a".repeat(MANAGED_SOCKET_PATH_MAX_BYTES);
    expect(managedSocketPathByteLength(ascii107)).toBe(107);
    expect(managedSocketPathByteLength("a".repeat(108))).toBe(108);
    // U+00E9 is two UTF-8 bytes; 54 * 2 = 108.
    expect(managedSocketPathByteLength("é".repeat(54))).toBe(108);
    expect(managedSocketPathByteLength(`${"é".repeat(53)}a`)).toBe(107);
  });
});

describe("privateRuntimeDirName and launch state path", () => {
  test("hashes the canonical runtime dir into a stable leaf name", () => {
    const canonical = "/canonical/runtime";
    const expected = `lando-${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;
    expect(privateRuntimeDirName(canonical)).toBe(expected);
  });

  test("launch state path is the pid path plus .launch.json", () => {
    expect(managedLaunchStatePath("/data/runtime/run/podman.pid")).toBe(
      "/data/runtime/run/podman.pid.launch.json",
    );
  });
});

describe("delegated scope launch", () => {
  const socketPath = "/data/my dir/café/podman.sock";
  const podmanArgv = [
    "/data/a=b/runtime/bin/podman",
    "--root",
    "/data/$x/storage",
    "system",
    "service",
    "--time=0",
    managedPodmanSocketUrl(socketPath),
  ];
  const launch = {
    systemdRun: "/usr/bin/systemd-run",
    expandEnvironmentFlag: true,
    privateRuntimeDir: "/run/user/1000/lando-ab",
  };

  test("wraps the exact podman argv in a delegated user scope using /bin/sh", () => {
    expect(managedPodmanScopeArgv(launch, podmanArgv)).toEqual([
      "/usr/bin/systemd-run",
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "-p",
      "Delegate=yes",
      "--expand-environment=no",
      "--description=Lando managed Podman runtime",
      "--",
      MANAGED_SCOPE_SH_BIN,
      "-c",
      'export XDG_RUNTIME_DIR="$1"; shift; exec "$@"',
      "lando-podman-scope",
      "/run/user/1000/lando-ab",
      ...podmanArgv,
    ]);
    expect(managedPodmanScopeArgv({ ...launch, expandEnvironmentFlag: false }, podmanArgv)).not.toContain(
      "--expand-environment=no",
    );
  });

  test("the launcher reaches the user manager through the real runtime dir and gets no bus address", () => {
    const env = managedPodmanScopeLauncherEnv(
      managedPodmanChildEnv(
        { XDG_RUNTIME_DIR: "/run/user/1000/lando-ab", DISABLE_HC_SYSTEMD: "true" },
        { HOME: "/home/u", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      ),
      "/run/user/1000",
    );
    expect(env).toEqual({ HOME: "/home/u", XDG_RUNTIME_DIR: "/run/user/1000", DISABLE_HC_SYSTEMD: "true" });
  });

  test("recognizes the launched pid at every exec stage and nothing else", () => {
    const wrapper = managedPodmanScopeArgv(launch, podmanArgv);
    const shStage = wrapper.slice(wrapper.indexOf("--") + 1);
    for (const stage of [wrapper, shStage, podmanArgv]) {
      expect(isManagedPodmanLaunchStage(stage, podmanArgv, launch.privateRuntimeDir, socketPath)).toBe(true);
      expect(isManagedPodmanLaunchStage(stage, podmanArgv, launch.privateRuntimeDir)).toBe(true);
      expect(isManagedPodmanLaunchStage(stage, podmanArgv)).toBe(true);
    }

    // Pre-fix daemon with unencoded unix:// socket path still matches when socketPath is supplied.
    const legacyPodmanArgv = [...podmanArgv.slice(0, -1), `unix://${socketPath}`];
    const legacyWrapper = managedPodmanScopeArgv(launch, legacyPodmanArgv);
    const legacyShStage = legacyWrapper.slice(legacyWrapper.indexOf("--") + 1);
    for (const stage of [legacyWrapper, legacyShStage, legacyPodmanArgv]) {
      expect(isManagedPodmanLaunchStage(stage, podmanArgv, launch.privateRuntimeDir, socketPath)).toBe(true);
      expect(isManagedPodmanLaunchStage(stage, podmanArgv, launch.privateRuntimeDir)).toBe(false);
    }
    const wrongSocketArgv = [...podmanArgv.slice(0, -1), "unix:///other/podman.sock"];
    expect(
      isManagedPodmanLaunchStage(wrongSocketArgv, podmanArgv, launch.privateRuntimeDir, socketPath),
    ).toBe(false);

    // Works unambiguously even when podmanArgv itself begins with /bin/sh.
    const shCommandArgv = ["/bin/sh", "-c", "sleep 60"];
    const shCommandWrapper = managedPodmanScopeArgv(launch, shCommandArgv);
    const shCommandStage = shCommandWrapper.slice(shCommandWrapper.indexOf("--") + 1);
    for (const stage of [shCommandWrapper, shCommandStage, shCommandArgv]) {
      expect(isManagedPodmanLaunchStage(stage, shCommandArgv, launch.privateRuntimeDir)).toBe(true);
      expect(isManagedPodmanLaunchStage(stage, shCommandArgv)).toBe(true);
    }
    expect(isManagedPodmanLaunchStage(["/bin/sh", "-c", "sleep 99"], shCommandArgv)).toBe(false);

    expect(isManagedPodmanLaunchStage(shStage, podmanArgv, "/run/user/1000/lando-other")).toBe(false);
    expect(isManagedPodmanLaunchStage([...shStage.slice(0, 4), "", ...podmanArgv], podmanArgv)).toBe(false);
    expect(isManagedPodmanLaunchStage(shStage.slice(0, 4), podmanArgv)).toBe(false);
    expect(isManagedPodmanLaunchStage([...shStage, "--extra"], podmanArgv)).toBe(false);
    expect(isManagedPodmanLaunchStage(["/bin/sh", "--", ...shStage], podmanArgv)).toBe(false);
    expect(isManagedPodmanLaunchStage(["/usr/bin/systemd-run", "--user", "--", ...shStage], podmanArgv)).toBe(
      false,
    );
    expect(isManagedPodmanLaunchStage(["systemd-run", "--scope", "--", ...shStage], podmanArgv)).toBe(false);
  });

  if (process.platform !== "win32") {
    test("real /bin/sh wrapper executes a binary under a data root containing '=' with exact argv and private XDG_RUNTIME_DIR", () => {
      const root = mkdtempSync(join(tmpdir(), "lando-eq=root-"));
      try {
        const binDir = join(root, "runtime=1", "bin");
        mkdirSync(binDir, { recursive: true });
        const fakePodman = join(binDir, "podman");
        writeFileSync(
          fakePodman,
          '#!/bin/sh\nprintf "XDG=%s\\n" "$XDG_RUNTIME_DIR"\nfor arg in "$@"; do printf "ARG=%s\\n" "$arg"; done\n',
        );
        chmodSync(fakePodman, 0o755);

        const targetArgv = [
          fakePodman,
          "--root",
          join(root, "storage=$HOME"),
          "system",
          "service",
          "--time=0",
          managedPodmanSocketUrl(join(root, "podman.sock")),
        ];
        const wrapper = managedPodmanScopeArgv(launch, targetArgv);
        const shArgv = wrapper.slice(wrapper.indexOf("--") + 1);
        const result = Bun.spawnSync([...shArgv], {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", XDG_RUNTIME_DIR: "/host/user-runtime" },
        });
        expect(result.exitCode).toBe(0);
        const lines = result.stdout.toString("utf8").trimEnd().split("\n");
        expect(lines).toEqual([
          `XDG=${launch.privateRuntimeDir}`,
          ...targetArgv.slice(1).map((arg) => `ARG=${arg}`),
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
