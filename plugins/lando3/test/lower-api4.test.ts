import { describe, expect, test } from "bun:test";
import { LEGACY_TAGGED } from "@lando/sdk/landofile";
import { ServiceConfig } from "@lando/sdk/schema";
import { Schema } from "effect";
import { lowerApi4Service } from "../src/lower-api4.ts";
import type { LoweringPatch, ServiceLoweringContext } from "../src/lowering-contract.ts";

const ctx: ServiceLoweringContext = {
  serviceFacts: {},
  serviceName: "leet",
  keyPath: ["services", "leet"],
  fallbackSourceId: "source",
  occurrenceAt: () => undefined,
  topLevel: { excludes: [], includes: [] },
};
const paths = (result: LoweringPatch, kind: string) =>
  result.diagnostics.filter((diagnostic) => diagnostic.kind === kind).map((diagnostic) => diagnostic.keyPath);
const path = (...relative: (string | number)[]) => ["services", "leet", ...relative];

describe("API-4 service lowering", () => {
  test("preserves a minimal service when defaults are disabled", () => {
    // Given
    const service = {
      api: 4,
      image: "curlimages/curl:8.10.1",
      command: ["sleep", "infinity"],
      "app-mount": false,
      certs: false,
    };
    // When
    const result = lowerApi4Service(service, ctx);
    // Then
    expect(result).toEqual({
      claims: [["api"], ["image"], ["command", 0], ["command", 1], ["certs"], ["app-mount"]],
      patch: {
        type: "lando",
        image: service.image,
        command: service.command,
        appMount: false,
        tls: { cert: false },
      },
      diagnostics: [],
    });
  });
  test.each([
    ["--port 8080", ["--port", "8080"]],
    ['sh -c "echo a b"', ["sh", "-c", "echo a b"]],
    ["echo a && echo b", ["echo", "a", "&&", "echo", "b"]],
    ['--"a b"=c \\x', ['--"a b"', "=c", "\\x"]],
    ['"unfinished', ["unfinished"]],
  ])("splits single-line %j into string-argv arguments", (value, argv) => {
    // Given / When
    const result = lowerApi4Service({ command: value, entrypoint: value }, ctx);
    // Then
    expect(result.patch.command).toEqual(argv);
    expect(result.patch.entrypoint).toEqual(argv);
    expect(paths(result, "rewritten")).toEqual([path("command"), path("entrypoint")]);
  });
  test("keeps a multi-line command as a script", () => {
    // Given
    const command = "set -e\nserve --port 8080\n";
    // When
    const result = lowerApi4Service({ command }, ctx);
    // Then
    expect(result.patch.command).toBe(command);
    expect(result.diagnostics).toEqual([]);
  });
  test.each([true, { agent: true }, { agent: false, keys: ["~/.ssh/deploy_key"] }])(
    "blocks image ssh %j and names git sources and build.app",
    (ssh) => {
      const result = lowerApi4Service({ image: { ssh } }, ctx);
      expect(paths(result, "unsupported")).toEqual([path("image", "ssh")]);
      expect(result.diagnostics[0]?.remediation).toContain("sources:");
      expect(result.diagnostics[0]?.remediation).toContain("build.app");
      expect(result.diagnostics[0]?.remediation).toMatch(/type: compose[^.]*gets no SSH agent/u);
      expect(result.blocked).toBe(true);
    },
  );
  test.each([false, { agent: false, keys: [] }])("accepts disabled image SSH %j", (ssh) => {
    const result = lowerApi4Service({ image: { ssh } }, ctx);
    expect(result.diagnostics).toEqual([]);
    expect(result.blocked).toBeUndefined();
  });
  test.each(["https://example.test/repo", "git@example.test:repo"])(
    "blocks remote context %s but can translate the neighboring local COPY",
    (remote) => {
      const result = lowerApi4Service(
        {
          image: {
            imagefile: "alpine",
            context: [{ source: remote }, { src: "./local", destination: "/src" }],
          },
        },
        ctx,
      );
      expect(paths(result, "unsupported")).toEqual([path("image", "context", 0)]);
      expect(result.diagnostics.find(({ kind }) => kind === "unsupported")?.remediation).toMatch(
        /sources:[\s\S]*not a drop-in replacement/u,
      );
      expect(result.patch.build).toEqual({
        context: ".",
        dockerfile_inline: 'FROM alpine\nCOPY ["local","/src"]',
      });
      expect(result.blocked).toBe(true);
    },
  );
  test("diagnoses each unsupported image subfield separately", () => {
    const result = lowerApi4Service(
      { image: { tag: "test", buildx: false, buildkit: true, groups: [{}, {}], steps: [{}, {}] } },
      ctx,
    );
    expect(paths(result, "dropped").sort()).toEqual([
      path("image", "buildkit"),
      path("image", "buildx"),
      path("image", "groups"),
      path("image", "tag"),
    ]);
    expect(paths(result, "unsupported")).toEqual([path("image", "steps")]);
    expect(result.diagnostics).toHaveLength(5);
  });
  test("rewrites inline Dockerfiles and carries Lando 3's parsed build arguments", () => {
    const result = lowerApi4Service({ image: { imagefile: "FROM alpine", args: [" A = x=y"] } }, ctx);
    expect(result.patch.build).toEqual({
      context: ".",
      dockerfile_inline: "FROM alpine",
      args: { A: "x" },
    });
    expect(paths(result, "rewritten")).toEqual([path("image", "imagefile")]);
    expect(() => Schema.decodeUnknownSync(ServiceConfig)(result.patch)).not.toThrow();
  });
  test("rewrites Dockerfile paths and mapping arguments", () => {
    const result = lowerApi4Service(
      { type: "l337", image: { dockerfile: "Dockerfile.dev", args: { N: 3 } } },
      ctx,
    );
    expect(result.patch).toEqual({
      type: "compose",
      appMount: false,
      build: { context: ".", dockerfile: "Dockerfile.dev", args: { N: "3" } },
    });
    expect(paths(result, "rewritten")).toEqual([path("image", "dockerfile")]);
  });
  test("lowers binds and diagnoses individual unsupported mount fields", () => {
    const result = lowerApi4Service(
      {
        mounts: [
          "./a:/a:ro",
          { source: "./b", destination: "/b", readOnly: false, includes: ["keep"] },
          { contents: "bytes", target: "/file" },
          { source: "./c", target: "/c", type: "copy" },
          { source: "./d", target: "/d", group: "www" },
        ],
      },
      ctx,
    );
    expect(result.patch.mounts).toEqual([
      { source: "./a", target: "/a", readOnly: true },
      { source: "./b", target: "/b" },
      { source: "./c", target: "/c" },
      { source: "./d", target: "/d" },
    ]);
    expect(paths(result, "dropped")).toEqual([
      path("mounts", 1, "readOnly"),
      path("mounts", 1, "includes"),
      path("mounts", 2, "contents"),
      path("mounts", 2),
      path("mounts", 4, "group"),
    ]);
    expect(result.diagnostics).toHaveLength(6);
  });
  test("diagnoses ownership and contents beside a kept bind", () => {
    const result = lowerApi4Service(
      {
        mounts: [
          { source: "./src", target: "/dst", contents: "literal", owner: "nginx", permissions: "775" },
        ],
        storage: [{ type: "image", destination: "/run", owner: "mysql", permissions: 777 }],
        image: {
          imagefile: "alpine",
          context: [{ source: "./src", destination: "/dst", owner: "nginx", permissions: "775" }],
        },
      },
      ctx,
    );
    expect(result.patch.mounts).toEqual([{ source: "./src", target: "/dst" }]);
    expect(result.patch.storage).toBeUndefined();
    expect(result.patch.build).toEqual({
      context: ".",
      dockerfile_inline: 'FROM alpine\nCOPY --chown=nginx --chmod=775 ["src","/dst"]',
    });
    expect(paths(result, "dropped")).toEqual([
      path("mounts", 0, "owner"),
      path("mounts", 0, "permissions"),
      path("mounts", 0, "contents"),
      path("storage", 0, "owner"),
      path("storage", 0, "permissions"),
      path("storage", 0),
    ]);
  });
  test("splits negated excludes into includes when app mount is expanded", () => {
    const result = lowerApi4Service(
      {
        "app-mount": { destination: "/app", excludes: ["node_modules", "!node_modules/keep"], type: "copy" },
      },
      ctx,
    );
    expect(result.patch.appMount).toEqual({
      target: "/app",
      excludes: ["node_modules"],
      includes: ["node_modules/keep"],
    });
    expect(paths(result, "needs-review")).toEqual([path("app-mount"), path("app-mount")]);
  });
  test.each([false, "disabled", "off"])("disables appMount when set to %s", (value) => {
    expect(lowerApi4Service({ appMount: value }, ctx).patch.appMount).toBe(false);
  });
  test("lowers six storage forms when persistent storage is present", () => {
    const result = lowerApi4Service(
      {
        "persistent-storage": [
          "/var/lib/data",
          { destination: "/cache", scope: "app" },
          { source: "known", target: "/known" },
          "./a:/b",
          { type: "bind", source: "./c", destination: "/d" },
          { type: "image", destination: "/image" },
        ],
      },
      ctx,
    );
    expect(result.patch.storage).toEqual([
      { store: "lando-app--leet--storage--var-lib-data-94388fea", target: "/var/lib/data" },
      { store: "lando-app_cache--4f7cfe6f", target: "/cache", scope: "app" },
      { store: "known", target: "/known" },
    ]);
    expect(result.patch.mounts).toEqual([
      { source: "./a", target: "/b" },
      { source: "./c", target: "/d" },
    ]);
    expect(paths(result, "dropped")).toEqual([path("persistent-storage", 5)]);
    expect(paths(result, "rewritten")).toEqual([path("persistent-storage")]);
  });
  test("derives endpoints when ports use API-4 shorthand", () => {
    const result = lowerApi4Service({ ports: ["8080/http", "8443/https", "0:80"] }, ctx);
    expect(result.patch.endpoints).toEqual([
      { kind: "published", protocol: "http", port: 8080, publication: {} },
      { kind: "published", protocol: "https", port: 8443, publication: {} },
      { kind: "published", protocol: "tcp", port: 80, publication: {} },
    ]);
    expect(result.patch.ports ?? []).toEqual([]);
    expect(result.patch.tls).toEqual({ cert: true });
    expect(paths(result, "rewritten")).toEqual([path("ports")]);
  });
  test.each([false, "custom.crt", { cert: "custom.crt", key: "custom.key" }] as const)(
    "preserves generation intent for certs (%j) with a translated HTTPS publication",
    (certs) => {
      const result = lowerApi4Service({ certs, ports: ["8443/https"] }, ctx);
      expect(result.patch.tls).toEqual({ cert: certs !== false });
    },
  );
  test("converts healthcheck timing and preserves its user", () => {
    const result = lowerApi4Service(
      { healthcheck: { command: "true", user: "root", retry: 100, delay: 1000 } },
      ctx,
    );
    expect(result.patch.readiness).toEqual({
      command: "true",
      user: "root",
      retries: 100,
      intervalSeconds: 1,
    });
    expect(paths(result, "dropped")).toEqual([]);
  });
  test("keeps disabled healthchecks as the canonical false switch", () => {
    const result = lowerApi4Service({ healthcheck: false }, ctx);
    expect(result.patch.readiness).toBe(false);
  });
  test("canonicalizes CA aliases when cas is supplied", () => {
    const result = lowerApi4Service({ security: { cas: ["./ca.pem"] } }, ctx);
    expect(result.patch.tls).toEqual({ cert: true, ca: { certs: ["./ca.pem"] } });
    expect(paths(result, "rewritten")).toEqual([path("security", "cas")]);
  });
  test("rejects tagged commands and CA entries without reading references", () => {
    const tagged = { [LEGACY_TAGGED]: true, tag: "!load", value: "./absent" };
    const result = lowerApi4Service(
      { command: tagged, entrypoint: [tagged], security: { ca: ["./ca.pem", tagged] } },
      ctx,
    );
    expect(paths(result, "unsupported")).toEqual([
      path("command"),
      path("entrypoint"),
      path("security", "ca", 1),
    ]);
    expect(result.patch.tls).toEqual({ cert: true, ca: { certs: ["./ca.pem"] } });
    expect(result.patch.command).toBeUndefined();
    expect(result.blocked).toBe(true);
  });
  test("drops every packages subkey even when false", () => {
    const result = lowerApi4Service({ packages: { git: true, "ssh-agent": true, sudo: false } }, ctx);
    expect(paths(result, "dropped")).toEqual([
      path("packages", "git"),
      path("packages", "ssh-agent"),
      path("packages", "sudo"),
    ]);
    expect(result.diagnostics).toHaveLength(3);
  });
  test("keeps scanner false as the typed scanner switch", () => {
    const result = lowerApi4Service({ scanner: false }, ctx);
    expect(result.patch).toEqual({ type: "lando", tls: { cert: true }, scanner: false });
    expect(result.diagnostics).toEqual([]);
  });
  test("drops home true and moreHttpPorts without blocking", () => {
    const result = lowerApi4Service({ home: true, moreHttpPorts: ["8888"] }, ctx);
    expect(paths(result, "dropped")).toEqual([path("moreHttpPorts"), path("home")]);
    expect(result.blocked).toBeUndefined();
    expect(result.diagnostics[1]?.message).toContain("Lando 4 default");
    expect(result.patch).not.toHaveProperty("home");
  });
  test("removes an authored LANDO_HOST_IP so capability decides it", () => {
    const result = lowerApi4Service({ environment: { LANDO_HOST_IP: "10.0.2.2", KEEP: "1" } }, ctx);
    expect(result.patch).toEqual({ type: "lando", tls: { cert: true }, environment: { KEEP: "1" } });
    expect(paths(result, "rewritten")).toEqual([path("environment", "LANDO_HOST_IP")]);
  });
  test("preserves ordinary fields and ignores fields owned by other lowerers", () => {
    const result = lowerApi4Service(
      {
        user: "www",
        working_dir: "/app",
        primary: true,
        hostnames: ["app.test"],
        labels: { x: "y" },
        environment: ["A=x=y"],
        volumes: ["data:/data"],
        networks: ["default"],
        certs: { cert: "cert.pem", key: "key.pem" },
        ports: ["8080:80"],
        build: { app: ["echo hi"] },
        tty: true,
        overrides: {},
      },
      ctx,
    );
    expect(result.patch).toEqual({
      type: "lando",
      user: "www",
      working_dir: "/app",
      hostnames: ["app.test"],
      labels: { x: "y" },
      environment: { A: "x=y" },
      volumes: ["data:/data"],
      networks: ["default"],
      tls: { cert: true },
      ports: ["8080:80"],
    });
    expect(() => Schema.decodeUnknownSync(ServiceConfig)(result.patch)).not.toThrow();
  });
});
