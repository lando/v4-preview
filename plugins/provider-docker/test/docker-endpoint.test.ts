import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import {
  DOCKER_TLS_FIXTURES,
  type FakeTlsEngine,
  startFakeTlsEngine,
  writeDockerTlsFiles,
} from "@lando/container-runtime/testing/docker-tls-engine";
import { taggedErrorJson } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { ProviderId } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Option, Redacted, Result } from "effect";

import {
  type DockerEndpoint,
  makeDockerApiClient,
  makeRuntimeProvider,
  plugin,
  resolveDockerHost,
} from "../src/index.ts";
import { dockerConfig, removeDockerConfigs, tempDir } from "./support/docker-config.ts";

afterEach(removeDockerConfigs);

const COLIMA = "unix:///Users/alice/.colima/default/docker.sock";

const PLAIN = { kind: "plain" } as const;
const SOCKET = { kind: "socket" } as const;

// A recognisable private-key body that is not a key.
const MALFORMED_KEY_BODY = "U0VDUkVULUtFWS1CWVRFUy1NVVNULU5PVC1MRUFL";
const MALFORMED_KEY = `-----BEGIN PRIVATE KEY-----\n${MALFORMED_KEY_BODY}\n-----END PRIVATE KEY-----\n`;
const MALFORMED_CERTIFICATE =
  "-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n";
const PEM_BODY = (pem: string): string => pem.split("\n")[2] ?? pem;

/** Every outward form a failure takes: text, JSON output, machine error, and a traced cause. */
const renderings = (error: unknown): ReadonlyArray<string> => [
  String(error),
  JSON.stringify(error),
  inspect(error, { depth: 10 }),
  JSON.stringify(taggedErrorJson(error)),
  Cause.pretty(Cause.fail(error)),
];

const materialOf = (endpoint: DockerEndpoint) => {
  if (endpoint.transport.kind !== "tls-material")
    throw new Error(`expected a TLS endpoint, got ${endpoint.host}`);
  return endpoint.transport.material;
};

const resolved = (options: Parameters<typeof resolveDockerHost>[0]) => {
  const result = resolveDockerHost(options);
  if (Result.isFailure(result)) throw new Error(`expected an endpoint, got ${result.failure.message}`);
  return result.success;
};

const rejected = (options: Parameters<typeof resolveDockerHost>[0]) => {
  const result = resolveDockerHost(options);
  if (Result.isSuccess(result)) throw new Error(`expected a failure, got ${result.success.host}`);
  return result.failure;
};

describe("Docker endpoint precedence", () => {
  test("an explicit host wins over every environment source", () => {
    const config = dockerConfig().context("colima", { Host: COLIMA }).current("colima");
    const env = {
      DOCKER_CONFIG: config.dir,
      LANDO_TEST_WINDOWS_DOCKER_SOCKET: "npipe://./pipe/win-test",
      LANDO_TEST_DOCKER_SOCKET: "/tmp/test.sock",
      DOCKER_HOST: "unix:///tmp/docker.sock",
      DOCKER_CONTEXT: "colima",
    };
    for (const platform of ["linux", "win32"] as const) {
      expect(resolved({ platform, dockerHost: "tcp://127.0.0.1:2375", env })).toEqual({
        host: "tcp://127.0.0.1:2375",
        source: { kind: "option" },
        transport: PLAIN,
      });
    }
  });

  test("test sockets win over DOCKER_HOST, the Windows one first on win32", () => {
    const env = {
      LANDO_TEST_WINDOWS_DOCKER_SOCKET: "npipe://./pipe/win-test",
      LANDO_TEST_DOCKER_SOCKET: "tcp://generic.example:2375",
      DOCKER_HOST: "tcp://env.example:2375",
    };
    expect(resolved({ platform: "win32", env })).toEqual({
      host: "npipe://./pipe/win-test",
      source: { kind: "LANDO_TEST_WINDOWS_DOCKER_SOCKET" },
      transport: SOCKET,
    });
    const generic = {
      host: "tcp://generic.example:2375",
      source: { kind: "LANDO_TEST_DOCKER_SOCKET" },
      transport: PLAIN,
    } as const;
    expect(resolved({ platform: "linux", env })).toEqual(generic);
    const { LANDO_TEST_WINDOWS_DOCKER_SOCKET: _windows, ...withoutWindowsSocket } = env;
    expect(resolved({ platform: "win32", env: withoutWindowsSocket })).toEqual(generic);
  });

  test("DOCKER_HOST wins over DOCKER_CONTEXT and the platform default, as in the Docker CLI", () => {
    const config = dockerConfig().context("colima", { Host: COLIMA });
    const env = {
      DOCKER_CONFIG: config.dir,
      DOCKER_HOST: "tcp://env.example:2375",
      DOCKER_CONTEXT: "colima",
    };
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(resolved({ platform, env })).toEqual({
        host: "tcp://env.example:2375",
        source: { kind: "DOCKER_HOST" },
        transport: PLAIN,
      });
    }
  });

  test("an empty DOCKER_HOST is unset and the context applies", () => {
    const config = dockerConfig().context("colima", { Host: COLIMA }).current("colima");
    expect(resolved({ platform: "darwin", env: { DOCKER_CONFIG: config.dir, DOCKER_HOST: "" } })).toEqual({
      host: COLIMA,
      source: { kind: "context", name: "colima" },
      transport: SOCKET,
    });
  });

  test("LANDO_DOCKER_DESKTOP wins over the context on Linux", () => {
    const home = tempDir();
    const config = dockerConfig().context("colima", { Host: COLIMA });
    expect(
      resolved({
        platform: "linux",
        env: { HOME: home, LANDO_DOCKER_DESKTOP: "1", DOCKER_CONFIG: config.dir, DOCKER_CONTEXT: "colima" },
      }),
    ).toEqual({
      host: `unix://${home}/.docker/desktop/docker.sock`,
      source: { kind: "LANDO_DOCKER_DESKTOP" },
      transport: SOCKET,
    });
  });

  test("with no override or context, the platform default applies", () => {
    const empty = tempDir();
    for (const platform of ["linux", "wsl", "darwin"] as const) {
      expect(resolved({ platform, env: { DOCKER_CONFIG: empty } })).toEqual({
        host: "unix:///var/run/docker.sock",
        source: { kind: "default" },
        transport: SOCKET,
      });
    }
    expect(resolved({ platform: "win32", env: { DOCKER_CONFIG: empty } })).toEqual({
      host: "npipe://./pipe/docker_engine",
      source: { kind: "default" },
      transport: SOCKET,
    });
  });
});

describe("Docker CLI context", () => {
  test("follows currentContext from config.json", () => {
    const config = dockerConfig()
      .context("orbstack", { Host: "unix:///Users/alice/.orbstack/run/docker.sock" })
      .current("orbstack");
    expect(resolved({ platform: "darwin", env: { DOCKER_CONFIG: config.dir } })).toEqual({
      host: "unix:///Users/alice/.orbstack/run/docker.sock",
      source: { kind: "context", name: "orbstack" },
      transport: SOCKET,
    });
  });

  test("DOCKER_CONTEXT wins over currentContext", () => {
    const config = dockerConfig()
      .context("colima", { Host: COLIMA })
      .context("orbstack", { Host: "unix:///Users/alice/.orbstack/run/docker.sock" })
      .current("orbstack");
    expect(
      resolved({ platform: "darwin", env: { DOCKER_CONFIG: config.dir, DOCKER_CONTEXT: "colima" } }),
    ).toEqual({ host: COLIMA, source: { kind: "context", name: "colima" }, transport: SOCKET });
  });

  test("finds the config under HOME on Unix and USERPROFILE on Windows", () => {
    const home = tempDir();
    dockerConfig(join(home, ".docker")).context("colima", { Host: COLIMA }).current("colima");
    const context = { kind: "context", name: "colima" } as const;
    expect(resolved({ platform: "darwin", env: { HOME: home } }).source).toEqual(context);
    expect(resolved({ platform: "win32", env: { USERPROFILE: home, HOME: tempDir() } }).source).toEqual(
      context,
    );
    expect(resolved({ platform: "win32", env: { HOME: home } }).source).toEqual({ kind: "default" });
  });

  test("the reserved default context means the platform default", () => {
    const config = dockerConfig().current("default");
    expect(resolved({ platform: "win32", env: { DOCKER_CONFIG: config.dir } })).toEqual({
      host: "npipe://./pipe/docker_engine",
      source: { kind: "default" },
      transport: SOCKET,
    });
    expect(
      resolved({ platform: "linux", env: { DOCKER_CONFIG: config.dir, DOCKER_CONTEXT: "default" } }),
    ).toEqual({ host: "unix:///var/run/docker.sock", source: { kind: "default" }, transport: SOCKET });
  });

  test("an unreadable config.json selects no context, as in the Docker CLI", () => {
    const config = dockerConfig();
    writeFileSync(join(config.dir, "config.json"), "{not json");
    expect(resolved({ platform: "linux", env: { DOCKER_CONFIG: config.dir } }).source).toEqual({
      kind: "default",
    });
  });

  test("Docker Desktop's Windows named pipe uses the same spelling as the default pipe", () => {
    const config = dockerConfig()
      .context("desktop-linux", { Host: "npipe:////./pipe/dockerDesktopLinuxEngine", SkipTLSVerify: false })
      .current("desktop-linux");
    expect(resolved({ platform: "win32", env: { DOCKER_CONFIG: config.dir } })).toEqual({
      host: "npipe://./pipe/dockerDesktopLinuxEngine",
      source: { kind: "context", name: "desktop-linux" },
      transport: SOCKET,
    });
  });

  test("every spelling of one socket resolves to the same endpoint", () => {
    const config = dockerConfig()
      .context("engine", { Host: "unix:///var/run/docker.sock" })
      .context("pipe", { Host: "npipe:////./pipe/docker_engine" });
    const linux = (env: Record<string, string>) => resolved({ platform: "linux", env }).host;
    const windows = (env: Record<string, string>) => resolved({ platform: "win32", env }).host;
    expect(linux({ DOCKER_CONFIG: config.dir, DOCKER_CONTEXT: "engine" })).toBe(
      "unix:///var/run/docker.sock",
    );
    expect(linux({ DOCKER_HOST: "/var/run/docker.sock" })).toBe("unix:///var/run/docker.sock");
    expect(linux({})).toBe("unix:///var/run/docker.sock");
    expect(windows({ DOCKER_CONFIG: config.dir, DOCKER_CONTEXT: "pipe" })).toBe(
      "npipe://./pipe/docker_engine",
    );
    expect(windows({ DOCKER_HOST: "npipe:////./pipe/docker_engine" })).toBe("npipe://./pipe/docker_engine");
    expect(windows({ DOCKER_HOST: "\\\\.\\pipe\\docker_engine" })).toBe("npipe://./pipe/docker_engine");
    expect(windows({})).toBe("npipe://./pipe/docker_engine");
  });

  test("a plain TCP context resolves to its host", () => {
    const config = dockerConfig().context("tcp", { Host: "tcp://127.0.0.1:2375", SkipTLSVerify: false });
    expect(
      resolved({ platform: "linux", env: { DOCKER_CONFIG: config.dir, DOCKER_CONTEXT: "tcp" } }).host,
    ).toBe("tcp://127.0.0.1:2375");
  });

  test("TLS files are ignored for a socket endpoint, as the Docker CLI ignores them", () => {
    const config = dockerConfig().context("colima", { Host: COLIMA }, ["ca.pem"]).current("colima");
    expect(resolved({ platform: "darwin", env: { DOCKER_CONFIG: config.dir } }).host).toBe(COLIMA);
  });
});

describe("Docker contexts with TLS", () => {
  test.each(["tcp://remote.example:2376", "https://remote.example:2376"])(
    "a %s context with ca.pem, cert.pem, and key.pem resolves with them",
    (host) => {
      const config = dockerConfig().context("remote", { Host: host, SkipTLSVerify: false }).current("remote");
      writeDockerTlsFiles(config.tlsDir("remote"));
      const endpoint = resolved({ platform: "linux", env: { DOCKER_CONFIG: config.dir } });
      expect(endpoint).toMatchObject({ host, source: { kind: "context", name: "remote" } });
      const material = materialOf(endpoint);
      expect(material).toMatchObject({
        directory: config.tlsDir("remote"),
        ca: DOCKER_TLS_FIXTURES.engineCa,
        cert: DOCKER_TLS_FIXTURES.clientCertificate,
      });
      expect(Redacted.value(material.key)).toBe(DOCKER_TLS_FIXTURES.clientKey);
    },
  );

  test("a context missing one of its TLS files names it", () => {
    const config = dockerConfig()
      .context("remote", { Host: "tcp://remote.example:2376" }, ["ca.pem", "cert.pem"])
      .current("remote");
    const error = rejected({ platform: "linux", env: { DOCKER_CONFIG: config.dir } });
    expect(error).toMatchObject({ source: { kind: "context", name: "remote" }, reason: "tls-files" });
    expect(error.message).toContain(`${join(config.tlsDir("remote"), "key.pem")} does not exist`);
    expect(error.remediation).toContain("docker context update remote");
  });

  test("an https context without TLS files cannot present a client certificate", () => {
    const config = dockerConfig().context("secure", { Host: "https://remote.example:2376" });
    const error = rejected({
      platform: "linux",
      env: { DOCKER_CONFIG: config.dir, DOCKER_CONTEXT: "secure" },
    });
    expect(error).toMatchObject({ source: { kind: "context", name: "secure" }, reason: "tls-files" });
    expect(error.message).toContain("ca.pem");
  });

  test("a TLS store that cannot be inspected fails instead of falling back to plain TCP", () => {
    const config = dockerConfig().context("remote", { Host: "tcp://remote.example:2376" }).current("remote");
    // A file where the store's directory belongs: the store exists but cannot be listed.
    const store = dirname(config.tlsDir("remote"));
    mkdirSync(dirname(store), { recursive: true });
    writeFileSync(store, "");
    const error = rejected({ platform: "linux", env: { DOCKER_CONFIG: config.dir } });
    expect(error).toMatchObject({ source: { kind: "context", name: "remote" }, reason: "tls-files" });
    expect(error.message).toContain("cannot be inspected (ENOTDIR)");
  });

  test.skipIf(process.getuid?.() === 0)(
    "an unreadable TLS store fails instead of falling back to plain TCP",
    () => {
      const config = dockerConfig()
        .context("remote", { Host: "tcp://remote.example:2376" })
        .current("remote");
      writeDockerTlsFiles(config.tlsDir("remote"));
      chmodSync(config.tlsDir("remote"), 0o000);
      try {
        const error = rejected({ platform: "linux", env: { DOCKER_CONFIG: config.dir } });
        expect(error).toMatchObject({ reason: "tls-files" });
        expect(error.message).toContain("cannot be inspected (EACCES)");
      } finally {
        chmodSync(config.tlsDir("remote"), 0o700);
      }
    },
  );

  test("a context that skips TLS verification is refused, with or without TLS files", () => {
    const config = dockerConfig()
      .context("insecure", { Host: "tcp://127.0.0.1:2376", SkipTLSVerify: true })
      .context("insecure-files", { Host: "tcp://127.0.0.1:2376", SkipTLSVerify: true }, [
        "ca.pem",
        "cert.pem",
        "key.pem",
      ]);
    for (const name of ["insecure", "insecure-files"]) {
      const error = rejected({ platform: "linux", env: { DOCKER_CONFIG: config.dir, DOCKER_CONTEXT: name } });
      expect(error).toMatchObject({ source: { kind: "context", name }, reason: "skip-tls-verify" });
      expect(error.remediation).toContain("skip-tls-verify=false");
    }
  });
});

describe("unsupported Docker contexts fail closed", () => {
  test("an ssh context names its scheme", () => {
    const config = dockerConfig().context("jump", { Host: "ssh://alice@build.example" });
    const error = rejected({ platform: "linux", env: { DOCKER_CONFIG: config.dir, DOCKER_CONTEXT: "jump" } });
    expect(error).toMatchObject({
      source: { kind: "context", name: "jump" },
      reason: "unsupported-endpoint",
    });
    expect(error.message).toContain("ssh://");
    expect(error.remediation).toContain("DOCKER_CONTEXT");
  });

  test("an unparsable endpoint is reported without echoing it", () => {
    const config = dockerConfig().context("odd", { Host: "alice:s3cret@build.example" });
    const error = rejected({ platform: "linux", env: { DOCKER_CONFIG: config.dir, DOCKER_CONTEXT: "odd" } });
    expect(error.reason).toBe("unsupported-endpoint");
    expect(error.message).not.toContain("s3cret");
  });

  test("a missing, unreadable, or endpoint-less context", () => {
    const config = dockerConfig().rawContext("broken", "{not json").context("empty", {});
    const env = (name: string) => ({ DOCKER_CONFIG: config.dir, DOCKER_CONTEXT: name });
    expect(rejected({ platform: "linux", env: env("missing") }).reason).toBe("not-found");
    expect(rejected({ platform: "linux", env: env("broken") }).reason).toBe("invalid-metadata");
    expect(rejected({ platform: "linux", env: env("empty") }).reason).toBe("no-docker-endpoint");
  });
});

describe("DOCKER_HOST and TLS", () => {
  const TCP = "tcp://remote.example:2376";

  test("DOCKER_TLS_VERIFY reads ca.pem, cert.pem, and key.pem from DOCKER_CERT_PATH", () => {
    const certs = writeDockerTlsFiles(tempDir());
    const endpoint = resolved({
      platform: "linux",
      env: { DOCKER_HOST: TCP, DOCKER_TLS_VERIFY: "1", DOCKER_CERT_PATH: certs, DOCKER_CONFIG: tempDir() },
    });
    expect(endpoint).toMatchObject({ host: TCP, source: { kind: "DOCKER_HOST" } });
    expect(materialOf(endpoint)).toMatchObject({
      directory: certs,
      ca: DOCKER_TLS_FIXTURES.engineCa,
      cert: DOCKER_TLS_FIXTURES.clientCertificate,
    });
  });

  test("without DOCKER_CERT_PATH the files come from the Docker config directory", () => {
    const config = writeDockerTlsFiles(tempDir());
    const home = tempDir();
    writeDockerTlsFiles(join(home, ".docker"));
    const directory = (env: Record<string, string>) =>
      materialOf(resolved({ platform: "linux", env: { DOCKER_HOST: TCP, DOCKER_TLS_VERIFY: "1", ...env } }))
        .directory;
    expect(directory({ DOCKER_CONFIG: config, HOME: home })).toBe(config);
    expect(directory({ HOME: home })).toBe(join(home, ".docker"));
  });

  test.each(["0", " "])(
    "DOCKER_TLS_VERIFY=%j still verifies: any nonempty value, as in the Docker CLI",
    (value) => {
      const certs = writeDockerTlsFiles(tempDir());
      const endpoint = resolved({
        platform: "linux",
        env: { DOCKER_HOST: TCP, DOCKER_TLS_VERIFY: value, DOCKER_CERT_PATH: certs },
      });
      expect(materialOf(endpoint).directory).toBe(certs);
    },
  );

  test.each(["1", " "])(
    "DOCKER_TLS=%j without DOCKER_TLS_VERIFY skips verification and is refused",
    (value) => {
      const error = rejected({ platform: "linux", env: { DOCKER_HOST: TCP, DOCKER_TLS: value } });
      expect(error).toMatchObject({ source: { kind: "DOCKER_HOST" }, reason: "skip-tls-verify" });
      expect(error.remediation).toContain("DOCKER_TLS_VERIFY=1");
      expect(error.remediation).not.toContain("plain TCP");
    },
  );

  test("empty TLS variables are unset, so the endpoint is plain TCP", () => {
    expect(
      resolved({ platform: "linux", env: { DOCKER_HOST: TCP, DOCKER_TLS_VERIFY: "", DOCKER_TLS: "" } })
        .transport,
    ).toEqual(PLAIN);
  });

  test("a missing or unreadable file is named before any connection", () => {
    const missing = writeDockerTlsFiles(tempDir(), {
      "ca.pem": DOCKER_TLS_FIXTURES.engineCa,
      "cert.pem": DOCKER_TLS_FIXTURES.clientCertificate,
    });
    const unreadable = writeDockerTlsFiles(tempDir());
    rmSync(join(unreadable, "key.pem"));
    mkdirSync(join(unreadable, "key.pem"));
    const failure = (certs: string) =>
      rejected({
        platform: "linux",
        env: { DOCKER_HOST: TCP, DOCKER_TLS_VERIFY: "1", DOCKER_CERT_PATH: certs },
      });
    expect(failure(missing)).toMatchObject({ source: { kind: "DOCKER_HOST" }, reason: "tls-files" });
    expect(failure(missing).message).toContain(`${join(missing, "key.pem")} does not exist`);
    expect(failure(unreadable).message).toContain(`${join(unreadable, "key.pem")} cannot be read`);
    expect(failure(missing).remediation).toContain("DOCKER_CERT_PATH");
  });

  test.each([
    { file: "ca.pem", contents: "", problem: "ca.pem is empty" },
    { file: "ca.pem", contents: MALFORMED_CERTIFICATE, problem: "ca.pem is not a valid PEM certificate" },
    { file: "cert.pem", contents: MALFORMED_CERTIFICATE, problem: "cert.pem is not a valid PEM certificate" },
    { file: "key.pem", contents: MALFORMED_KEY, problem: "key.pem is not a valid PEM private key" },
    { file: "key.pem", contents: DOCKER_TLS_FIXTURES.engineKey, problem: "are not a matching pair" },
  ])("$problem: refused before any connection, without echoing a key", ({ file, contents, problem }) => {
    const certs = writeDockerTlsFiles(tempDir());
    writeFileSync(join(certs, file), contents);
    const error = rejected({
      platform: "linux",
      env: { DOCKER_HOST: TCP, DOCKER_TLS_VERIFY: "1", DOCKER_CERT_PATH: certs },
    });
    expect(error).toMatchObject({ source: { kind: "DOCKER_HOST" }, reason: "tls-files" });
    expect(error.message).toContain(problem);
    for (const rendered of renderings(error)) {
      expect(rendered).not.toContain(MALFORMED_KEY_BODY);
      expect(rendered).not.toContain(PEM_BODY(DOCKER_TLS_FIXTURES.clientKey));
      expect(rendered).not.toContain(PEM_BODY(DOCKER_TLS_FIXTURES.engineKey));
    }
  });

  test("with no DOCKER_CERT_PATH and no home directory there is nowhere to read the files", () => {
    expect(rejected({ platform: "linux", env: { DOCKER_HOST: TCP, DOCKER_TLS_VERIFY: "1" } }).reason).toBe(
      "tls-files",
    );
  });

  test.each(["https://remote.example:2376", "http://remote.example:2376"])(
    "%s follows the same TLS policy as tcp://, so the scheme cannot downgrade it",
    (host) => {
      const certs = writeDockerTlsFiles(tempDir());
      // DOCKER_TLS_VERIFY=0 still verifies: material is read, never an unverified connection.
      const verified = resolved({
        platform: "linux",
        env: { DOCKER_HOST: host, DOCKER_TLS_VERIFY: "0", DOCKER_CERT_PATH: certs },
      });
      expect(materialOf(verified).directory).toBe(certs);
      // Missing material refuses instead of connecting plain or unverified.
      expect(
        rejected({
          platform: "linux",
          env: { DOCKER_HOST: host, DOCKER_TLS_VERIFY: "0", DOCKER_CERT_PATH: tempDir() },
        }).reason,
      ).toBe("tls-files");
      // DOCKER_TLS without verification is refused for every network scheme.
      expect(rejected({ platform: "linux", env: { DOCKER_HOST: host, DOCKER_TLS: "1" } }).reason).toBe(
        "skip-tls-verify",
      );
    },
  );

  test("an https:// DOCKER_HOST with no TLS variables is verified against the system CA roots", () => {
    expect(
      resolved({ platform: "linux", env: { DOCKER_HOST: "https://remote.example:2376" } }).transport,
    ).toEqual({ kind: "system-ca" });
    expect(
      resolved({ platform: "linux", dockerHost: "HTTPS://remote.example:2376", env: {} }).transport,
    ).toEqual({
      kind: "system-ca",
    });
    expect(
      resolved({ platform: "linux", env: { DOCKER_HOST: "http://remote.example:2375" } }).transport,
    ).toEqual(PLAIN);
  });

  test.each(["TCP://remote.example:2376", "Http://remote.example:2376", "HTTPS://remote.example:2376"])(
    "%s: scheme casing cannot bypass TLS policy",
    (host) => {
      expect(rejected({ platform: "linux", env: { DOCKER_HOST: host, DOCKER_TLS: "1" } }).reason).toBe(
        "skip-tls-verify",
      );
      const certs = writeDockerTlsFiles(tempDir());
      const endpoint = resolved({
        platform: "linux",
        env: { DOCKER_HOST: host, DOCKER_TLS_VERIFY: "1", DOCKER_CERT_PATH: certs },
      });
      expect(endpoint.host).toBe(host.toLowerCase());
      expect(materialOf(endpoint).directory).toBe(certs);
    },
  );

  test("a DOCKER_HOST that is neither a URL nor a socket path is refused before any connection", () => {
    const error = rejected({ platform: "linux", env: { DOCKER_HOST: "engine.example:2375" } });
    expect(error).toMatchObject({ source: { kind: "DOCKER_HOST" }, reason: "unsupported-endpoint" });
    expect(error.message).toBe("DOCKER_HOST has an endpoint the docker provider cannot parse.");
    expect(resolved({ platform: "linux", env: { DOCKER_HOST: "/run/docker.sock" } })).toEqual({
      host: "unix:///run/docker.sock",
      source: { kind: "DOCKER_HOST" },
      transport: SOCKET,
    });
    expect(
      resolved({ platform: "win32", env: { DOCKER_HOST: "\\\\.\\pipe\\docker_engine" } }).transport,
    ).toEqual(SOCKET);
  });

  test("an unsupported DOCKER_HOST scheme is refused, naming only the scheme", () => {
    const error = rejected({ platform: "linux", env: { DOCKER_HOST: "ssh://alice@build.example" } });
    expect(error).toMatchObject({ source: { kind: "DOCKER_HOST" }, reason: "unsupported-endpoint" });
    expect(error.message).toContain("ssh://");
    expect(error.message).not.toContain("alice");
  });

  test("the explicit option follows the same TLS policy as DOCKER_HOST", () => {
    expect(
      rejected({
        platform: "linux",
        dockerHost: "https://remote.example:2376",
        env: { DOCKER_TLS: "1" },
      }),
    ).toMatchObject({ source: { kind: "option" }, reason: "skip-tls-verify" });
    expect(rejected({ platform: "linux", dockerHost: "ssh://alice@build.example", env: {} }).reason).toBe(
      "unsupported-endpoint",
    );
  });

  test("TLS variables do not apply to a socket DOCKER_HOST, as in the Docker CLI", () => {
    expect(
      resolved({
        platform: "linux",
        env: { DOCKER_HOST: "unix:///tmp/docker.sock", DOCKER_TLS_VERIFY: "1" },
      }),
    ).toEqual({ host: "unix:///tmp/docker.sock", source: { kind: "DOCKER_HOST" }, transport: SOCKET });
  });

  test("the resolved endpoint never renders the client key", () => {
    const certs = writeDockerTlsFiles(tempDir());
    const endpoint = resolved({
      platform: "linux",
      env: { DOCKER_HOST: TCP, DOCKER_TLS_VERIFY: "1", DOCKER_CERT_PATH: certs },
    });
    const keyLine = DOCKER_TLS_FIXTURES.clientKey.split("\n")[2] ?? "";
    for (const rendered of [
      String(materialOf(endpoint).key),
      JSON.stringify(endpoint),
      inspect(endpoint, { depth: 10 }),
    ]) {
      expect(rendered).not.toContain(keyLine);
    }
  });
});

const expectUnavailable = (exit: Exit.Exit<unknown, unknown>, details: Record<string, string>) => {
  if (!Exit.isFailure(exit)) throw new Error("expected a failure");
  const error = Cause.findErrorOption(exit.cause);
  if (Option.isNone(error)) throw new Error(`expected a typed failure, got ${Cause.pretty(exit.cause)}`);
  expect(error.value).toBeInstanceOf(ProviderUnavailableError);
  expect(error.value).toMatchObject({ providerId: "docker", details });
};

const purgeHook = () => {
  const purge = plugin.runtimeProviders?.get(ProviderId.make("docker"))?.purge;
  if (purge === undefined) throw new Error("docker provider has no purge hook");
  return (env: Record<string, string>) =>
    purge({ platform: "linux", env, dataRoot: tempDir(), buildStore: tempDir() });
};

/** A plain TCP port that records what each client sends first. */
const recordingListener = () => {
  const firstBytes: number[] = [];
  const listener = Bun.listen<{ seen: boolean }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { seen: false };
      },
      data(socket, chunk) {
        if (socket.data.seen) return;
        socket.data.seen = true;
        firstBytes.push(chunk[0] ?? -1);
        socket.end();
      },
    },
  });
  return { listener, firstBytes };
};

// The first byte of a TLS handshake record; a plaintext HTTP request starts with a method letter.
const TLS_HANDSHAKE = 0x16;

describe("an unusable endpoint stops the provider before it talks to an engine", () => {
  const skipVerifyContext = () =>
    dockerConfig()
      .context("remote", { Host: "tcp://remote.example:2376", SkipTLSVerify: true })
      .current("remote");

  test("provider construction", async () => {
    const config = skipVerifyContext();
    expectUnavailable(
      await Effect.runPromiseExit(
        makeRuntimeProvider({ platform: "linux", env: { DOCKER_CONFIG: config.dir } }),
      ),
      { source: "context", contextName: "remote", reason: "skip-tls-verify" },
    );
  });

  test("a TLS DOCKER_HOST with a missing key opens no connection", async () => {
    let connections = 0;
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open() {
          connections += 1;
        },
        data() {},
      },
    });
    const certs = writeDockerTlsFiles(tempDir(), { "ca.pem": DOCKER_TLS_FIXTURES.engineCa });
    const env = {
      DOCKER_HOST: `tcp://127.0.0.1:${listener.port}`,
      DOCKER_TLS_VERIFY: "1",
      DOCKER_CERT_PATH: certs,
    };
    try {
      expectUnavailable(await Effect.runPromiseExit(makeRuntimeProvider({ platform: "linux", env })), {
        source: "DOCKER_HOST",
        reason: "tls-files",
      });
      const preflight = await Effect.runPromise(purgeHook()(env));
      expect(preflight).toMatchObject({ kind: "skipped", endpoint: "DOCKER_HOST" });
      expect(connections).toBe(0);
    } finally {
      listener.stop(true);
    }
  });

  test("data-root purge skips the engine instead of sweeping the default socket", async () => {
    const config = skipVerifyContext();
    const preflight = await Effect.runPromise(purgeHook()({ DOCKER_CONFIG: config.dir }));
    expect(preflight).toEqual({
      kind: "skipped",
      endpoint: 'Docker context "remote"',
      proofFailure: { provider: "docker", probe: "connection", reason: "unavailable" },
      reason:
        'Docker context "remote" skips verifying the engine\'s TLS certificate, and the docker provider always verifies it.',
    });
  });
});

describe("a TLS endpoint reaches the engine only over TLS", () => {
  const engines: FakeTlsEngine[] = [];
  afterEach(async () => {
    await Promise.all(engines.splice(0).map((engine) => engine.close()));
  });
  const engine = async () => {
    const started = await startFakeTlsEngine();
    engines.push(started);
    return started;
  };

  test("provider construction presents the client certificate from DOCKER_CERT_PATH", async () => {
    const fake = await engine();
    const env = {
      DOCKER_HOST: fake.host,
      DOCKER_TLS_VERIFY: "1",
      DOCKER_CERT_PATH: writeDockerTlsFiles(tempDir()),
    };
    const exit = await Effect.runPromiseExit(makeRuntimeProvider({ platform: "linux", env }));
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(fake.clientNames).toContain("lando-test-client");
    expect(fake.requests.some((line) => line.includes("/info"))).toBe(true);
  });

  test("provider construction presents the client certificate from a Docker context", async () => {
    const fake = await engine();
    const config = dockerConfig().context("remote-tls", { Host: fake.host }).current("remote-tls");
    writeDockerTlsFiles(config.tlsDir("remote-tls"));
    const exit = await Effect.runPromiseExit(
      makeRuntimeProvider({ platform: "linux", env: { DOCKER_CONFIG: config.dir } }),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(fake.clientNames).toContain("lando-test-client");
  });

  test("the purge preflight presents the client certificate", async () => {
    const fake = await engine();
    const env = {
      DOCKER_HOST: fake.host,
      DOCKER_TLS_VERIFY: "1",
      DOCKER_CERT_PATH: writeDockerTlsFiles(tempDir()),
    };
    await Effect.runPromiseExit(purgeHook()(env));
    expect(fake.requests.some((line) => line.includes("/_ping"))).toBe(true);
    expect(fake.clientNames).toContain("lando-test-client");
  });

  test("an injected client factory receives the endpoint's TLS material", async () => {
    const seen: DockerEndpoint[] = [];
    const env = {
      DOCKER_HOST: "tcp://127.0.0.1:2376",
      DOCKER_TLS_VERIFY: "1",
      DOCKER_CERT_PATH: writeDockerTlsFiles(tempDir()),
    };
    await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        env,
        dockerApiFactory: (endpoint) => {
          seen.push(endpoint);
          return { info: Effect.succeed({}) };
        },
      }),
    );
    expect(seen.map((endpoint) => materialOf(endpoint).directory)).toEqual([env.DOCKER_CERT_PATH]);
  });

  test("no construction site sends plaintext to a TLS port", async () => {
    const { listener, firstBytes } = recordingListener();
    const host = `tcp://127.0.0.1:${listener.port}`;
    const env = {
      DOCKER_HOST: host,
      DOCKER_TLS_VERIFY: "1",
      DOCKER_CERT_PATH: writeDockerTlsFiles(tempDir()),
    };
    try {
      await Effect.runPromiseExit(makeRuntimeProvider({ platform: "linux", env }));
      await Effect.runPromiseExit(purgeHook()(env));
      const tls = resolveDockerHost({ platform: "linux", env });
      if (Result.isFailure(tls)) throw new Error(tls.failure.message);
      const request = makeDockerApiClient(tls.success).request;
      if (request !== undefined) await Effect.runPromiseExit(request({ method: "GET", path: "/info" }));
      expect(firstBytes.length).toBeGreaterThanOrEqual(3);
      expect(new Set(firstBytes)).toEqual(new Set([TLS_HANDSHAKE]));
    } finally {
      listener.stop(true);
    }
  });
});
