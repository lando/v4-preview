import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import type { RuntimeNetworkSettingsShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { ensureRuntime } from "../src/ensure-runtime.ts";
import type { PodmanServiceSpec } from "../src/podman-service-args.ts";
import { makeDigestKey } from "../src/runtime-network.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { makeRuntimeProvider } from "./provider-fixture.ts";
import { installLinuxRuntimeFixture } from "./support/installed-runtime-fixture.ts";

const PASSWORD = "s3cret-proxy-word";
const PROXY = { http: `http://me:${PASSWORD}@proxy.corp:8080`, noProxy: ["corp.example"] };
const CORP_PEM = "-----BEGIN CERTIFICATE-----\ncorp\n-----END CERTIFICATE-----\n";
const DEFAULT_REGISTRIES = 'unqualified-search-registries = ["docker.io"]\n';
const DIGEST = "LANDO_MANAGED_NETWORK_SETTINGS";

type NetworkSettings = Omit<RuntimeNetworkSettingsShape, "configReadAt">;

const runtimePaths = (root: string) => ({
  podmanBin: join(root, "bin", "podman"),
  runtimeBinDir: join(root, "bin"),
  storageDir: join(root, "storage"),
  runRoot: join(root, "run"),
  configDir: join(root, "config"),
  socketPath: join(root, "run", "podman.sock"),
  pidPath: join(root, "run", "podman.pid"),
});

const withRoot = async (run: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-runtime-network-"));
  try {
    await mkdir(join(root, "run"), { recursive: true });
    await installLinuxRuntimeFixture(join(root, "bin"));
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

/** A managed runtime whose service is a fake that stays up until something stops it. */
const makeRuntime = (root: string) => {
  const paths = runtimePaths(root);
  const launches: PodmanServiceSpec[] = [];
  let nextPid = 5000;
  let running: number | undefined;
  let marker: string | null = null;
  const ensure = (
    settings: NetworkSettings = {},
    {
      key = "key",
      env = process.env,
      configReadAt = Date.now(),
      runtimeBundleVersion,
    }: {
      readonly key?: string;
      readonly env?: Readonly<Record<string, string | undefined>>;
      readonly configReadAt?: number;
      readonly runtimeBundleVersion?: string;
    } = {},
  ) =>
    Effect.runPromise(
      ensureRuntime({
        ...paths,
        env,
        privateRuntimeDir: join(root, "private"),
        platform: "linux",
        podmanApi: {
          info: Effect.succeed({}),
          ping: Effect.suspend(() =>
            running === undefined
              ? Effect.fail(
                  new ProviderUnavailableError({
                    providerId: "lando",
                    operation: "podman-api",
                    message: "unreachable",
                    remediation: "test",
                  }),
                )
              : Effect.void,
          ),
        },
        serviceRunner: {
          launch: (spec) =>
            Effect.sync(() => {
              launches.push(spec);
              nextPid += 1;
              running = nextPid;
              return nextPid;
            }),
          isAlive: (pid) => Effect.sync(() => pid === running),
          isServiceProcess: (pid) => Effect.sync(() => pid === running),
          terminate: (pid) =>
            Effect.sync(() => {
              if (pid === running) running = undefined;
            }),
        },
        generationStore: {
          get: Effect.sync(() => marker),
          set: (value) =>
            Effect.sync(() => {
              marker = value;
            }),
        },
        bootIdReader: () => Effect.succeed("boot"),
        pidNamespaceReader: () => Effect.succeed("pid:[1]"),
        ...(runtimeBundleVersion === undefined ? {} : { runtimeBundleVersion }),
        runtimeNetwork: {
          settings: { configReadAt, ...settings },
          digestKey:
            Object.keys(settings).length === 0
              ? Effect.die("nothing to tell apart when nothing is configured")
              : Effect.succeed(key),
        },
      }),
    );
  return { paths, launches, ensure };
};

const certificates = (...pems: string[]) => Effect.succeed(pems);

describe("the managed Linux service", () => {
  test("keeps its launch record and files when nothing is configured", () =>
    withRoot(async (root) => {
      const { paths, launches, ensure } = makeRuntime(root);
      await ensure();
      await ensure();
      expect(launches).toHaveLength(1);
      expect(Object.keys(launches[0]?.env ?? {}).sort()).toEqual([
        "CONTAINERS_CONF",
        "CONTAINERS_REGISTRIES_CONF",
        "DISABLE_HC_SYSTEMD",
        "LANDO_MANAGED_CONFIG_REVISION",
        "PATH",
        "XDG_CONFIG_HOME",
        "XDG_RUNTIME_DIR",
      ]);
      expect(await readFile(join(paths.configDir, "registries.conf"), "utf8")).toBe(DEFAULT_REGISTRIES);
      expect((await readdir(paths.configDir)).sort()).toEqual([
        "containers",
        "containers.conf",
        "registries.conf",
      ]);
    }));

  test("relaunches once for each change of settings, and once more when they are removed", () =>
    withRoot(async (root) => {
      const { launches, ensure } = makeRuntime(root);
      const mirrors = { "docker.io": ["mirror.gcr.io"], "ghcr.io": ["mirror.corp.example"] };
      const reordered = { "ghcr.io": ["mirror.corp.example"], "docker.io": ["mirror.gcr.io"] };
      const steps: ReadonlyArray<readonly [NetworkSettings | undefined, number]> = [
        [undefined, 1],
        [{ proxy: PROXY }, 2],
        [{ proxy: { ...PROXY } }, 2],
        [{ proxy: { ...PROXY, http: "http://other.corp:8080" } }, 3],
        [{ registryMirrors: mirrors }, 4],
        [{ registryMirrors: reordered }, 4],
        [{ ca: { trustHost: false, certificates: certificates(CORP_PEM) } }, 5],
        [{ ca: { trustHost: false, certificates: certificates(CORP_PEM.replace("corp", "new")) } }, 6],
        [undefined, 7],
        [undefined, 7],
      ];
      for (const [settings, expected] of steps) {
        await ensure(settings);
        expect(launches).toHaveLength(expected);
      }
    }));

  test("records only a keyed digest of the proxy", () =>
    withRoot(async (root) => {
      const { paths, launches, ensure } = makeRuntime(root);
      await ensure({ proxy: PROXY }, { key: "first-key" });
      const record = await readFile(`${paths.pidPath}.launch.json`, "utf8");
      expect(record).toContain(DIGEST);
      expect(JSON.stringify(launches)).not.toContain(PASSWORD);
      expect(record).not.toContain("proxy.corp");
      await ensure({ proxy: PROXY }, { key: "second-key" });
      expect(launches[1]?.env?.[DIGEST]).not.toBe(launches[0]?.env?.[DIGEST]);
    }));

  test("trusts only the configured certificates when trustHost is false, then the host's again", () =>
    withRoot(async (root) => {
      const { launches, ensure } = makeRuntime(root);
      await ensure({ ca: { trustHost: false, certificates: certificates(CORP_PEM) } });
      const bundle = launches[0]?.env?.SSL_CERT_FILE ?? "";
      expect(await readFile(bundle, "utf8")).toBe(CORP_PEM);
      const directory = launches[0]?.env?.SSL_CERT_DIR ?? "";
      expect(await readdir(directory)).toEqual([bundle.slice(directory.length + 1)]);

      await ensure();
      expect(launches[1]?.env).not.toHaveProperty("SSL_CERT_FILE");
      expect(launches[1]?.env).not.toHaveProperty("SSL_CERT_DIR");
      expect(existsSync(directory)).toBe(false);
    }));

  test("adds the configured certificates to the host's roots by default", () =>
    withRoot(async (root) => {
      const { launches, ensure } = makeRuntime(root);
      await ensure({ ca: { trustHost: true, certificates: certificates(CORP_PEM) } });
      const bundle = await readFile(launches[0]?.env?.SSL_CERT_FILE ?? "", "utf8");
      expect(bundle.endsWith(CORP_PEM)).toBe(true);
      expect(bundle.match(/BEGIN CERTIFICATE/gu)?.length ?? 0).toBeGreaterThan(20);
      expect(launches[0]?.env).not.toHaveProperty("SSL_CERT_DIR");
    }));

  const MIRRORS = { registryMirrors: { "docker.io": ["mirror.gcr.io"] } };
  test.each<readonly [string, NetworkSettings]>([
    [
      "that has other settings",
      { proxy: PROXY, ca: { trustHost: false, certificates: certificates(CORP_PEM) } },
    ],
    ["that has no settings", {}],
  ])("a process %s with older config leaves the running service alone", (_name, stale) =>
    withRoot(async (root) => {
      const { paths, launches, ensure } = makeRuntime(root);
      const registries = join(paths.configDir, "registries.conf");
      const configReadAt = Date.now() - 1;
      await ensure(MIRRORS);
      const written = await readFile(registries, "utf8");
      await ensure(stale, { configReadAt });
      expect(launches).toHaveLength(1);
      expect(await readFile(registries, "utf8")).toBe(written);

      await ensure(stale, { configReadAt, runtimeBundleVersion: "9.9.9" });
      expect(launches).toHaveLength(2);
      expect(launches[1]?.env?.[DIGEST] === undefined).toBe(Object.keys(stale).length === 0);
    }),
  );

  test("a process with older config leaves a service without settings alone", () =>
    withRoot(async (root) => {
      const { launches, ensure } = makeRuntime(root);
      const configReadAt = Date.now() - 1;
      await ensure();
      await ensure({ proxy: PROXY }, { configReadAt });
      expect(launches).toHaveLength(1);
    }));

  test("the newest config wins, even when a process with older config launched the service last", () =>
    withRoot(async (root) => {
      const { launches, ensure } = makeRuntime(root);
      await ensure({}, { configReadAt: 1 });
      await ensure({ proxy: PROXY }, { configReadAt: 2 });
      expect(launches).toHaveLength(2);
    }));

  test("a launch record without a time counts as older than any config", () =>
    withRoot(async (root) => {
      const { paths, launches, ensure } = makeRuntime(root);
      await ensure();
      const file = `${paths.pidPath}.launch.json`;
      const { configReadAt: _configReadAt, ...record } = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify(record));
      await ensure({}, { configReadAt: 0 });
      expect(launches).toHaveLength(1);
      await ensure({ proxy: PROXY }, { configReadAt: 0 });
      expect(launches).toHaveLength(2);
    }));

  test("keeps the roots the user's own SSL_CERT_FILE supplies, and the host's when that file is gone", () =>
    withRoot(async (root) => {
      const { paths, ensure } = makeRuntime(root);
      const own = join(root, "own-roots.pem");
      const ownPem = CORP_PEM.replace("corp", "own");
      await writeFile(own, ownPem);
      const bundle = join(paths.configDir, "ca", "ca-bundle.pem");
      const ca = (pem: string) => ({ ca: { trustHost: true, certificates: certificates(pem) } });
      await ensure(ca(CORP_PEM), { env: { ...process.env, SSL_CERT_FILE: own } });
      expect(await readFile(bundle, "utf8")).toBe(ownPem + CORP_PEM);

      await rm(own);
      const next = CORP_PEM.replace("corp", "next");
      await ensure(ca(next), { env: { ...process.env, SSL_CERT_FILE: own } });
      const fallback = await readFile(bundle, "utf8");
      expect(fallback.endsWith(next)).toBe(true);
      expect(fallback.match(/BEGIN CERTIFICATE/gu)?.length ?? 0).toBeGreaterThan(20);
    }));

  test("an unreadable certificate stops the command and leaves the running service alone", () =>
    withRoot(async (root) => {
      const { launches, ensure } = makeRuntime(root);
      await ensure();
      const unreadable = new ProviderUnavailableError({
        providerId: "lando",
        operation: "setup",
        message: "CA certificate could not be read: /corp.pem",
        remediation: "Point tls.ca.certs at readable host CA files.",
      });
      await expect(
        ensure({ ca: { trustHost: true, certificates: Effect.fail(unreadable) } }),
      ).rejects.toThrow("/corp.pem");
      await ensure();
      expect(launches).toHaveLength(1);
    }));

  test("writes mirrors for the service to read, and the default file once they are gone", () =>
    withRoot(async (root) => {
      const { paths, ensure } = makeRuntime(root);
      const file = join(paths.configDir, "registries.conf");
      await ensure({
        registryMirrors: {
          "docker.io": ["mirror.gcr.io", "http://10.0.0.5:5000/hub"],
          "ghcr.io": ["https://m.example"],
        },
      });
      expect(Bun.TOML.parse(await readFile(file, "utf8"))).toEqual({
        "unqualified-search-registries": ["docker.io"],
        registry: [
          {
            location: "docker.io",
            mirror: [{ location: "mirror.gcr.io" }, { location: "10.0.0.5:5000/hub", insecure: true }],
          },
          { location: "ghcr.io", mirror: [{ location: "m.example" }] },
        ],
      });
      await ensure();
      expect(await readFile(file, "utf8")).toBe(DEFAULT_REGISTRIES);
    }));
});

test("the digest key is created once and then kept", async () => {
  const store = makePluginStateStore(
    makeTestStateStore().service,
    AbsolutePath.make("/state/provider-lando"),
    ownerOnlyFileAccess,
  );
  const first = await Effect.runPromise(makeDigestKey(store));
  expect(first).toMatch(/^[0-9a-f]{64}$/u);
  expect(await Effect.runPromise(makeDigestKey(store))).toBe(first);
});

/** Every file under `root` that holds `text`. */
const filesHolding = async (root: string, text: string): Promise<readonly string[]> => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  const contents = await Promise.all(
    files.map(async (file) => [file, await readFile(file, "utf8")] as const),
  );
  return contents.filter(([, content]) => content.includes(text)).map(([file]) => file);
};

test.skipIf(process.platform !== "linux")(
  "the launched service gets the configured proxy in its environment and nowhere else",
  () =>
    withRoot(async (root) => {
      const paths = runtimePaths(root);
      const observed = await mkdtemp(join(tmpdir(), "lando-runtime-network-env-"));
      const env = join(observed, "env");
      const sessionDir = join(observed, "session");
      try {
        await mkdir(sessionDir, { mode: 0o700 });
        await writeFile(
          paths.podmanBin,
          `#!/bin/sh\necho "$@" > ${observed}/argv\nenv > ${env}.partial\nmv ${env}.partial ${env}\nexec sleep 30\n`,
        );
        await chmod(paths.podmanBin, 0o755);
        const launched = Effect.suspend(() =>
          existsSync(env)
            ? Effect.void
            : Effect.fail(
                new ProviderUnavailableError({
                  providerId: "lando",
                  operation: "podman-api",
                  message: "unreachable",
                  remediation: "test",
                }),
              ),
        );
        const provider = await Effect.runPromise(
          makeRuntimeProvider({
            sanitizeAppliedPlan: stripHostProxyRunLando,
            platform: "linux",
            env: {
              ...process.env,
              XDG_RUNTIME_DIR: sessionDir,
              HTTPS_PROXY: "http://shell.example:3128",
              all_proxy: "http://shell.example:3128",
            },
            podmanApi: { info: Effect.succeed({}), ping: launched },
            runtimeBinDir: paths.runtimeBinDir,
            runtimeRunDir: paths.runRoot,
            runtimeStorageDir: paths.storageDir,
            runtimeConfigDir: paths.configDir,
            providerSocketPath: paths.socketPath,
            providerPidPath: paths.pidPath,
            runtimeNetwork: { settings: { configReadAt: 0, proxy: PROXY }, digestKey: Effect.succeed("key") },
          }),
        );
        await Effect.runPromise(provider.ensureReady ?? Effect.void);

        const proxyVariables = (await readFile(env, "utf8"))
          .split("\n")
          .filter((line) => /proxy/iu.test(line))
          .sort();
        expect(proxyVariables).toEqual(
          [
            `HTTP_PROXY=${PROXY.http}`,
            `http_proxy=${PROXY.http}`,
            "NO_PROXY=corp.example",
            "no_proxy=corp.example",
          ].sort(),
        );
        expect(await readFile(join(observed, "argv"), "utf8")).not.toContain(PASSWORD);
        expect(await filesHolding(root, PASSWORD)).toEqual([]);
        process.kill(Number(await readFile(paths.pidPath, "utf8")));
      } finally {
        await rm(observed, { recursive: true, force: true });
      }
    }),
);
