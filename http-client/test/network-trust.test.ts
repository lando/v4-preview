import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GlobalConfig } from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { testCaPem } from "@lando/sdk/test";
import { Context, Effect, Schema } from "effect";
import {
  loadCaPems,
  readHostCaPems,
  resolveServiceInherit,
  resolveTrust,
  withHostTrust,
} from "../src/network-trust.ts";

describe("host CA trust", () => {
  const configured = {
    proxy: { https: "http://proxy.example:3128", noProxy: ["localhost"] },
    caPems: ["custom-root"],
    trustHost: true,
  } as const;
  const stores = { default: ["public-root", "shared-root"], system: ["shared-root", "host-root"] };

  test.each(["darwin", "win32"])(
    "on %s, trusts and passes on roots only the host store holds",
    (platform) => {
      expect(readHostCaPems(platform, (store) => stores[store])).toEqual([
        "public-root",
        "shared-root",
        "host-root",
      ]);
      expect(withHostTrust(configured, ["host-root"], platform)).toEqual({
        proxy: configured.proxy,
        caPems: ["host-root", "custom-root"],
        trustHost: false,
      });
      expect(withHostTrust(undefined, ["host-root"], platform)).toEqual({
        proxy: { noProxy: [] },
        caPems: ["host-root"],
        trustHost: false,
      });
    },
  );

  test("on Linux, keeps the default store, which leaves out CAs the distribution turned off", () => {
    expect(readHostCaPems("linux", (store) => stores[store])).toEqual(stores.default);
    expect(withHostTrust(configured, ["host-root"], "linux")).toBe(configured);
  });

  test("keeps the host opt-out, and the default store when the host has no roots", () => {
    const isolated = { ...configured, trustHost: false };
    expect(withHostTrust(isolated, ["host-root"], "darwin")).toBe(isolated);
    expect(withHostTrust(undefined, [], "win32")).toBeUndefined();
  });
});

describe("core network trust", () => {
  test("loads PEM files with stable UTF-8 SHA-256 digests", async () => {
    const directory = await mkdtemp(join(tmpdir(), "lando-ca-pems-"));
    const firstPath = join(directory, "first.pem");
    const secondPath = join(directory, "second.pem");
    const firstPem = testCaPem(0);
    const secondPem = testCaPem(1);

    try {
      await writeFile(firstPath, firstPem, "utf-8");
      await writeFile(secondPath, secondPem, "utf-8");

      const loaded = await Effect.runPromise(loadCaPems([firstPath, secondPath]));

      expect(loaded).toEqual([
        {
          path: firstPath,
          pem: firstPem,
          digest: createHash("sha256").update(firstPem, "utf-8").digest("hex"),
        },
        {
          path: secondPath,
          pem: secondPem,
          digest: createHash("sha256").update(secondPem, "utf-8").digest("hex"),
        },
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each([
    ["text with no certificate block", "not a certificate\n"],
    [
      "a certificate block that does not parse",
      "-----BEGIN CERTIFICATE-----\nbogus\n-----END CERTIFICATE-----\n",
    ],
  ])("rejects %s at load, naming the file", async (_label, contents) => {
    // Given: a configured CA file Bun would otherwise reject later as FailedToOpenSocket.
    const directory = await mkdtemp(join(tmpdir(), "lando-bad-ca-"));
    const badPath = join(directory, "corp-root.pem");
    try {
      await writeFile(badPath, contents, "utf-8");
      // When
      const result = await Effect.runPromise(Effect.result(loadCaPems([badPath])));
      // Then
      if (result._tag !== "Failure") throw new Error("expected CA PEM loading to fail");
      expect(result.failure).toMatchObject({ _tag: "CaPemLoadError", path: badPath });
      expect(result.failure.message).toContain(badPath);
      expect(result.failure.remediation).toContain("BEGIN CERTIFICATE");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("fails unreadable paths with path-named remediation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "lando-missing-ca-"));
    const missingPath = join(directory, "missing.pem");

    try {
      const result = await Effect.runPromise(Effect.result(loadCaPems([missingPath])));

      expect(result._tag).toBe("Failure");
      if (result._tag !== "Failure") throw new Error("expected CA PEM loading to fail");
      expect(result.failure._tag).toBe("CaPemLoadError");
      expect(result.failure.path).toBe(missingPath);
      expect(result.failure.message).toContain(missingPath);
      expect(result.failure.remediation).toContain("tls.ca.certs");
      expect(result.failure.remediation).toContain("LANDO_TLS_CA_CERTS");
      expect(result.failure.remediation).toContain("services.<name>.tls.ca.certs");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  const inherits = (inherit: boolean) => ({ tls: { ca: { inherit } }, outboundProxy: { inherit } });
  test.each([
    ["nothing set", [], { tlsCa: true, outboundProxy: false }],
    ["config.yml", [undefined, undefined, inherits(false)], { tlsCa: false, outboundProxy: false }],
    [
      "the app over config.yml",
      [undefined, inherits(true), inherits(false)],
      { tlsCa: true, outboundProxy: true },
    ],
    [
      "the service over both",
      [inherits(false), inherits(true), inherits(true)],
      { tlsCa: false, outboundProxy: false },
    ],
    [
      "each key on its own",
      [{ tls: { ca: { inherit: false } } }, { outboundProxy: { inherit: true } }, inherits(false)],
      { tlsCa: false, outboundProxy: true },
    ],
  ] as const)("service inheritance follows %s", (_name, layers, expected) => {
    expect(resolveServiceInherit(...layers)).toEqual(expected);
  });
});

describe("resolveTrust", () => {
  test("returns injected trust without reading ConfigService", async () => {
    const injected = {
      proxy: { https: "http://proxy.example:3128", noProxy: [] as const },
      caPems: ["injected-pem"],
      trustHost: false,
    };
    let loaded = false;
    const context = Context.make(
      ConfigService,
      ConfigService.of({
        load: Effect.sync(() => {
          loaded = true;
          return Schema.decodeUnknownSync(GlobalConfig)({});
        }),
        get: () => Effect.die("injected trust must not read config"),
      }),
    );
    const resolved = await Effect.runPromise(resolveTrust(context, injected, {}));
    expect(resolved).toEqual(injected);
    expect(loaded).toBe(false);
  });

  test("returns undefined when ConfigService is absent", async () => {
    const resolved = await Effect.runPromise(resolveTrust(Context.empty(), undefined, {}));
    expect(resolved).toBeUndefined();
  });

  test("refuses an unusable LANDO_TLS_CA_CERTS and says how to write it", async () => {
    const config = Schema.decodeUnknownSync(GlobalConfig)({});
    const context = Context.make(
      ConfigService,
      ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
    );
    const failure = await Effect.runPromise(
      Effect.flip(resolveTrust(context, undefined, { LANDO_TLS_CA_CERTS: "/corp.pem" })),
    );
    expect(failure).toMatchObject({
      _tag: "HttpTrustError",
      remediation: expect.stringContaining("Set LANDO_TLS_CA_CERTS to a JSON array"),
    });
  });

  test("loads plan from ConfigService and CA PEMs from disk", async () => {
    const directory = await mkdtemp(join(tmpdir(), "lando-resolve-trust-"));
    const caPath = join(directory, "custom.pem");
    const pem = testCaPem(2);
    try {
      await writeFile(caPath, pem, "utf-8");
      const config = Schema.decodeUnknownSync(GlobalConfig)({
        tls: { ca: { certs: [caPath], trustHost: false } },
        outboundProxy: { https: "http://cfg-proxy:8080" },
      });
      const context = Context.make(
        ConfigService,
        ConfigService.of({
          load: Effect.succeed(config),
          get: (key) => Effect.succeed(config[key]),
        }),
      );
      const resolved = await Effect.runPromise(resolveTrust(context, undefined, {}));
      expect(resolved).toEqual({
        proxy: { https: "http://cfg-proxy:8080", noProxy: [] },
        caPems: [pem],
        trustHost: false,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("fails with HttpTrustError when a CA path is unreadable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "lando-resolve-trust-miss-"));
    const missing = join(directory, "missing.pem");
    try {
      const config = Schema.decodeUnknownSync(GlobalConfig)({
        tls: { ca: { certs: [missing] } },
      });
      const context = Context.make(
        ConfigService,
        ConfigService.of({
          load: Effect.succeed(config),
          get: (key) => Effect.succeed(config[key]),
        }),
      );
      const result = await Effect.runPromise(Effect.result(resolveTrust(context, undefined, {})));
      expect(result._tag).toBe("Failure");
      if (result._tag !== "Failure") throw new Error("expected resolveTrust failure");
      expect(result.failure._tag).toBe("HttpTrustError");
      expect(result.failure.kind).toBe("missing-custom-ca");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
