import { afterEach, describe, expect, test } from "bun:test";
import { makeRuntimeProvider } from "@lando/provider-docker";
import { Effect } from "effect";

import { dockerConfig, removeDockerConfigs } from "./support/docker-config.ts";

afterEach(removeDockerConfigs);

const advisories = (env: Record<string, string>) =>
  Effect.runPromise(
    makeRuntimeProvider({ platform: "linux", env, dockerApi: { info: Effect.succeed({}) } }).pipe(
      Effect.map((provider) => provider.advisories ?? []),
    ),
  );

describe("plaintext Docker endpoint advisory", () => {
  test.each([
    "tcp://engine.example",
    "HTTP://192.0.2.5",
    "tcp://[2001:db8::1]",
    "tcp://127.0.0.1.example",
    "http://0.0.0.0",
    "tcp://[::]",
    "http://engine.localhost",
    "http://localhost.",
  ])("warns about unencrypted TCP to %s without refusing it", async (host) => {
    const [warning, ...rest] = await advisories({ DOCKER_HOST: host });
    expect(rest).toEqual([]);
    expect(warning).toMatchObject({
      code: "LANDO_DOCKER_PLAINTEXT_ENDPOINT",
      context: { source: "DOCKER_HOST" },
    });
    expect(warning?.remediation).toContain("DOCKER_TLS_VERIFY=1");
    expect(warning?.remediation).toContain("DOCKER_CERT_PATH");
  });

  test.each([
    "tcp://LOCALHOST:2375",
    "http://127.3.2.1",
    "tcp://[::1]",
    "tcp://[::ffff:127.0.0.1]",
    "unix:///var/run/docker.sock",
    "npipe://./pipe/docker_engine",
    "https://engine.example:2376",
  ])("does not warn for %s", async (host) => {
    expect(await advisories({ DOCKER_HOST: host })).toEqual([]);
  });

  test("does not warn when DOCKER_TLS_VERIFY turns a tcp:// endpoint into verified TLS", async () => {
    const config = dockerConfig().context("remote", {}, ["ca.pem", "cert.pem", "key.pem"]);
    expect(
      await advisories({
        DOCKER_HOST: "tcp://engine.example:2376",
        DOCKER_TLS_VERIFY: "1",
        DOCKER_CERT_PATH: config.tlsDir("remote"),
      }),
    ).toEqual([]);
  });

  test("names the context and how to add TLS material to it, without credentials", async () => {
    const config = dockerConfig()
      .context("remote", { Host: "tcp://alice:secret@engine.example:2375/proxy-prefix" })
      .current("remote");
    const [warning] = await advisories({ DOCKER_CONFIG: config.dir });
    expect(warning).toMatchObject({
      code: "LANDO_DOCKER_PLAINTEXT_ENDPOINT",
      context: {
        source: "context",
        contextName: "remote",
        endpoint: expect.stringMatching(/^tcp:\/\/engine\.example:2375#prefix=[a-f0-9]{64}$/u),
      },
    });
    expect(warning?.remediation).toContain("docker context update remote");
    expect(warning?.remediation).not.toContain("DOCKER_TLS_VERIFY");
    expect(JSON.stringify(warning)).not.toMatch(/alice|secret|proxy-prefix/u);
  });

  test("tells a test socket override to point at a local socket", async () => {
    const [warning] = await advisories({ LANDO_TEST_DOCKER_SOCKET: "tcp://engine.example:2375" });
    expect(warning).toMatchObject({ context: { source: "LANDO_TEST_DOCKER_SOCKET" } });
    expect(warning?.remediation).toBe("Set LANDO_TEST_DOCKER_SOCKET to a local socket.");
  });
});
