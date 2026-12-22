import { afterEach, describe, expect, test } from "bun:test";
import type { PluginDoctorCheckInput } from "@lando/sdk/plugins";
import { PluginDoctorReport } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import { plugin } from "../src/index.ts";
import { dockerConfig, removeDockerConfigs } from "./support/docker-config.ts";

afterEach(removeDockerConfigs);

const endpointCheck = () => {
  const check = plugin.doctorChecks?.find((candidate) => candidate.id === "docker-endpoint");
  if (check === undefined) throw new Error("docker-endpoint check is not contributed");
  return check;
};

const run = (env: Record<string, string | undefined>, providerId = "docker") => {
  const input: PluginDoctorCheckInput = {
    providerId,
    platform: "linux",
    env,
    userDataRoot: undefined,
    binDir: undefined,
    stateDir: undefined,
  };
  return Effect.runPromise(endpointCheck().run(input));
};

const decodes = (report: unknown) =>
  Schema.decodeUnknownResult(PluginDoctorReport, { onExcessProperty: "error" })(report)._tag === "Success";

describe("docker-endpoint doctor check", () => {
  test("reports nothing when another provider is selected", async () => {
    expect(await run({}, "lando")).toEqual([]);
  });

  test("reports the endpoint and the environment source that chose it", async () => {
    const [report] = await run({ DOCKER_HOST: "unix:///tmp/docker.sock" });
    expect(report).toMatchObject({
      status: "pass",
      context: { endpoint: "unix:///tmp/docker.sock", source: "DOCKER_HOST", transport: "socket" },
    });
    expect(decodes(report)).toBe(true);
  });

  test("never reports endpoint credentials or a secret proxy prefix", async () => {
    const [report] = await run({ DOCKER_HOST: "https://alice:secret@remote.example:2376/proxy-prefix" });
    expect(report).toMatchObject({ status: "pass", context: { transport: "system-ca" } });
    expect(JSON.stringify(report)).not.toContain("secret");
    expect(JSON.stringify(report)).not.toContain("proxy-prefix");
    expect(report?.context.endpoint).toMatch(/^https:\/\/remote\.example:2376#prefix=[a-f0-9]{64}$/u);
  });

  test.each([
    ["unix:///tmp/docker.sock", "socket"],
    ["npipe://./pipe/docker_engine", "socket"],
    ["tcp://engine.example:2375", "plain"],
    ["http://127.0.0.1:2375", "plain"],
    ["https://engine.example:2376", "system-ca"],
  ] as const)("reports %s as %s transport and passes", async (host, transport) => {
    const [report] = await run({ DOCKER_HOST: host });
    expect(report).toMatchObject({ status: "pass", severity: "info", context: { transport }, solutions: [] });
    expect(decodes(report)).toBe(true);
  });

  test("redacts a context endpoint's credentials and proxy prefix", async () => {
    const config = dockerConfig()
      .context("remote", { Host: "tcp://alice:secret@engine.example:2375/proxy-prefix" })
      .current("remote");
    const [report] = await run({ DOCKER_CONFIG: config.dir });
    expect(report).toMatchObject({
      status: "pass",
      context: { source: "context", contextName: "remote", transport: "plain" },
    });
    expect(report?.runtimeStatus).toContain("engine.example");
    expect(JSON.stringify(report)).not.toMatch(/alice|secret|proxy-prefix/u);
  });

  test("names the active Docker context", async () => {
    const config = dockerConfig()
      .context("colima", { Host: "unix:///home/alice/.colima/default/docker.sock" })
      .current("colima");
    const [report] = await run({ DOCKER_CONFIG: config.dir });
    expect(report).toMatchObject({
      status: "pass",
      runtimeStatus: "unix:///home/alice/.colima/default/docker.sock (Docker context colima)",
      context: {
        endpoint: "unix:///home/alice/.colima/default/docker.sock",
        source: "context",
        contextName: "colima",
        transport: "socket",
      },
    });
    expect(decodes(report)).toBe(true);
  });

  test("passes for a context with TLS files", async () => {
    const config = dockerConfig()
      .context("remote", { Host: "tcp://remote.example:2376" }, ["ca.pem", "cert.pem", "key.pem"])
      .current("remote");
    const [report] = await run({ DOCKER_CONFIG: config.dir });
    expect(report).toMatchObject({
      status: "pass",
      context: {
        endpoint: "tcp://remote.example:2376",
        source: "context",
        contextName: "remote",
        transport: "tls-material",
      },
    });
    expect(decodes(report)).toBe(true);
  });

  test.each(["http", "https"])("reports verified client material for %s endpoints", async (scheme) => {
    const config = dockerConfig().context("remote", {}, ["ca.pem", "cert.pem", "key.pem"]);
    const [report] = await run({
      DOCKER_HOST: `${scheme}://engine.example:2376`,
      DOCKER_TLS_VERIFY: "0",
      DOCKER_CERT_PATH: config.tlsDir("remote"),
    });
    expect(report).toMatchObject({ status: "pass", context: { transport: "tls-material" }, solutions: [] });
  });

  test("fails with remediation when the active context is missing a TLS file", async () => {
    const config = dockerConfig()
      .context("remote", { Host: "tcp://remote.example:2376" }, ["ca.pem", "cert.pem"])
      .current("remote");
    const [report] = await run({ DOCKER_CONFIG: config.dir });
    expect(report).toMatchObject({
      status: "fail",
      severity: "error",
      context: { source: "context", contextName: "remote", reason: "tls-files" },
    });
    expect(report?.solutions[0]?.description).toContain("docker context update remote");
    expect(decodes(report)).toBe(true);
  });
});
