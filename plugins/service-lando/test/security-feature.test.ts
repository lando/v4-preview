import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { composeService } from "@lando/engine/services/feature";

import { PortablePath, ProviderId, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { ServiceFeatureDefinition } from "@lando/sdk/services";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Option, Schema } from "effect";
import { serviceFeatures } from "../src/features/index.ts";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const NO_PROXY_PAIR = { NO_PROXY: "localhost", no_proxy: "localhost" };

const FeatureExtension = Schema.Struct({
  buildSteps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        phase: Schema.String,
        command: Schema.Unknown,
        user: Schema.optionalKey(Schema.String),
        laterStepEnvironment: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        buildKeyInputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
        caFiles: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              path: Schema.String,
              digest: Schema.String,
              archiveName: Schema.String,
            }),
          ),
        ),
      }),
    ),
  ),
});

const securityFeature = (): ServiceFeatureDefinition => {
  const definition = serviceFeatures.get("lando.security");
  expect(definition).toBeDefined();
  if (definition === undefined) throw new Error("lando.security feature missing");
  return definition;
};

const composeSecurity = (
  config: Readonly<Record<string, unknown>> = {},
  serviceType = "node:22",
  environment: Readonly<Record<string, string>> = {},
) =>
  composeService({
    base: {
      name: ServiceName.make("web"),
      type: serviceType,
      provider: ProviderId.make("lando"),
      primary: true,
      environment,
      defaultFeatures: [],
    },
    baseKind: "lando",
    appName: "security-test",
    appSlug: "security-test",
    appRoot: "/srv/apps/security-test",
    normalizedConfig: { type: serviceType, environment },
    features: [{ id: "lando.security", config, definition: securityFeature() }],
  });

const composeSecurityPlan = (
  config: Readonly<Record<string, unknown>> = {},
  serviceType = "node:22",
  environment: Readonly<Record<string, string>> = {},
): Promise<ServicePlan> =>
  Effect.runPromise(
    composeSecurity(config, serviceType, environment).pipe(Effect.map(makeServicePlanFixture)),
  );

const buildStepsFor = (plan: ServicePlan) =>
  Schema.decodeUnknownSync(FeatureExtension)(plan.extensions["@lando/core/service-features"]).buildSteps ??
  [];

const LocalCaStep = Schema.Struct({
  id: Schema.Literal("lando.security:local-ca-trust"),
  command: Schema.Tuple([Schema.String, Schema.String, Schema.String]),
  advisory: Schema.optionalKey(Schema.Struct({ code: Schema.String, remediation: Schema.String })),
});

const localCaSteps = (plan: ServicePlan) => {
  const extension = plan.extensions["@lando/core/service-features"];
  const steps =
    typeof extension === "object" && extension !== null && "buildSteps" in extension
      ? extension.buildSteps
      : [];
  return (Array.isArray(steps) ? steps : []).filter(Schema.is(LocalCaStep));
};

const caEnvironment = (
  plan: ServicePlan,
): Readonly<Record<string, import("@lando/sdk/schema").EnvironmentValue | undefined>> => ({
  NODE_EXTRA_CA_CERTS: plan.environment.NODE_EXTRA_CA_CERTS,
  REQUESTS_CA_BUNDLE: plan.environment.REQUESTS_CA_BUNDLE,
  SSL_CERT_FILE: plan.environment.SSL_CERT_FILE,
  SSL_CERT_DIR: plan.environment.SSL_CERT_DIR,
  LANDO_CA_CERT: plan.environment.LANDO_CA_CERT,
  LANDO_CA_BUNDLE: plan.environment.LANDO_CA_BUNDLE,
  LANDO_CA_DIR: plan.environment.LANDO_CA_DIR,
});

describe("lando.security feature", () => {
  test("treats empty default config as a no-op", async () => {
    const plan = await composeSecurityPlan();

    expect(plan.mounts).toEqual([]);
    expect(plan.environment).toEqual({});
    expect(buildStepsFor(plan)).toEqual([]);
  });

  test("rejects a non-SHA-256 digest before constructing mount intent", async () => {
    expect(serviceFeatures.has("lando.security")).toBe(true);
    const exit = await Effect.runPromiseExit(
      composeSecurity({
        injectCa: true,
        cas: [{ path: "/host/corp.pem", digest: "not-a-digest" }],
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
      expect(error?._tag).toBe("ServiceFeatureError");
      expect(error && "feature" in error ? error.feature : undefined).toBe("lando.security");
    }
  });

  test("ignores CA payload when CA injection is disabled", async () => {
    const plan = await composeSecurityPlan({
      injectCa: false,
      cas: [{ path: "/host/corp.pem", digest: DIGEST_A }],
    });

    expect(plan.mounts).toEqual([]);
    expect(caEnvironment(plan)).toEqual({
      NODE_EXTRA_CA_CERTS: undefined,
      REQUESTS_CA_BUNDLE: undefined,
      SSL_CERT_FILE: undefined,
      SSL_CERT_DIR: undefined,
      LANDO_CA_CERT: undefined,
      LANDO_CA_BUNDLE: undefined,
      LANDO_CA_DIR: undefined,
    });
    expect(buildStepsFor(plan)).toEqual([]);
  });

  test("materializes CA mounts, trust env, and sorted build-key inputs", async () => {
    const plan = await composeSecurityPlan({
      injectCa: true,
      cas: [
        { path: "/host/b.pem", digest: DIGEST_B },
        { path: "/host/a.pem", digest: DIGEST_A },
      ],
    });

    expect(plan.mounts).toEqual([
      {
        origin: "service",
        type: "bind",
        source: "/host/b.pem",
        target: PortablePath.make(`/usr/local/share/ca-certificates/lando-${DIGEST_B}.crt`),
        readOnly: true,
        realization: "passthrough",
      },
      {
        type: "bind",
        source: "/host/a.pem",
        origin: "service",
        target: PortablePath.make(`/usr/local/share/ca-certificates/lando-${DIGEST_A}.crt`),
        readOnly: true,
        realization: "passthrough",
      },
    ]);
    expect(caEnvironment(plan)).toEqual({
      NODE_EXTRA_CA_CERTS: "/etc/lando/certs/ca-bundle.pem",
      REQUESTS_CA_BUNDLE: undefined,
      SSL_CERT_FILE: "/etc/lando/certs/ca-bundle.pem",
      SSL_CERT_DIR: "/etc/lando/certs",
      LANDO_CA_CERT: "/etc/lando/certs/ca-bundle.pem",
      LANDO_CA_BUNDLE: "/etc/lando/certs/ca-bundle.pem",
      LANDO_CA_DIR: "/etc/lando/certs",
    });
    const steps = buildStepsFor(plan);
    const rawSteps =
      (plan.extensions["@lando/core/service-features"] as { buildSteps?: ReadonlyArray<object> } | undefined)
        ?.buildSteps ?? [];
    expect(steps).toEqual([
      {
        id: "lando.security:trust-store",
        phase: "build",
        command: expect.any(String),
        user: "root",
        laterStepEnvironment: {
          NODE_EXTRA_CA_CERTS: "/etc/lando/certs/ca-bundle.pem",
          SSL_CERT_FILE: "/etc/lando/certs/ca-bundle.pem",
          SSL_CERT_DIR: "/etc/lando/certs",
          LANDO_CA_CERT: "/etc/lando/certs/ca-bundle.pem",
          LANDO_CA_BUNDLE: "/etc/lando/certs/ca-bundle.pem",
          LANDO_CA_DIR: "/etc/lando/certs",
        },
        buildKeyInputs: { caDigests: [DIGEST_A, DIGEST_B] },
        caFiles: [
          { path: "/host/b.pem", digest: DIGEST_B, archiveName: `lando-${DIGEST_B}.crt` },
          { path: "/host/a.pem", digest: DIGEST_A, archiveName: `lando-${DIGEST_A}.crt` },
        ],
      },
    ]);
    expect("privileged" in (rawSteps[0] ?? {})).toBe(false);
  });

  const proxyEnvironment = (plan: ServicePlan) =>
    Object.fromEntries(
      Object.entries(plan.environment).filter(
        ([name]) => /_proxy$/iu.test(name) && name !== "NODE_USE_ENV_PROXY",
      ),
    );
  const HTTP = "http://user:pass@proxy.example.test:8080";
  const HTTPS = "http://proxy.example.test:8443";

  test("sets each configured proxy variable in both cases", async () => {
    const plan = await composeSecurityPlan({
      injectProxy: true,
      proxy: { https: HTTPS, noProxy: ["localhost", ".lndo.site"] },
    });

    expect(proxyEnvironment(plan)).toEqual({
      HTTPS_PROXY: HTTPS,
      https_proxy: HTTPS,
      NO_PROXY: "localhost,.lndo.site",
      no_proxy: "localhost,.lndo.site",
    });
    expect(plan.mounts).toEqual([]);
    expect(buildStepsFor(plan)).toEqual([]);
  });

  test.each([
    [
      "http_proxy",
      { http_proxy: "http://mine:1" },
      { HTTPS_PROXY: HTTPS, https_proxy: HTTPS, ...NO_PROXY_PAIR },
    ],
    ["HTTPS_PROXY", { HTTPS_PROXY: "" }, { HTTP_PROXY: HTTP, http_proxy: HTTP, ...NO_PROXY_PAIR }],
    ["all_proxy", { all_proxy: "http://mine:1" }, NO_PROXY_PAIR],
    [
      "No_Proxy",
      { No_Proxy: "mine.test" },
      { HTTP_PROXY: HTTP, http_proxy: HTTP, HTTPS_PROXY: HTTPS, https_proxy: HTTPS },
    ],
  ])("leaves an authored %s alone, whichever case it uses", async (_name, authored, planned) => {
    const plan = await composeSecurityPlan(
      { injectProxy: true, proxy: { http: HTTP, https: HTTPS, noProxy: ["localhost"] } },
      "php:8.4",
      authored,
    );

    expect(proxyEnvironment(plan)).toEqual({ ...planned, ...authored });
  });

  test.each([
    ["node:24", { https: HTTPS }, {}, "1"],
    ["node:24", { https: HTTPS }, { NODE_USE_ENV_PROXY: "0" }, "0"],
    ["node:24", { https: HTTPS }, { ALL_PROXY: "http://mine:1" }, undefined],
    ["node:24", {}, {}, undefined],
    ["php:8.4", { https: HTTPS }, {}, undefined],
  ])(
    "tells %s with proxy %j and environment %j to use the proxy: %s",
    async (type, proxy, authored, expected) => {
      const plan = await composeSecurityPlan(
        { injectProxy: true, proxy: { ...proxy, noProxy: [] } },
        type,
        authored,
      );

      expect(plan.environment.NODE_USE_ENV_PROXY).toBe(expected);
    },
  );

  test.each(["3.11", "3.12", "3.13", "3.14", "3.15"])(
    "adds the Requests CA bundle to Python %s when CA injection is active",
    async (version) => {
      const plan = await composeSecurityPlan(
        {
          injectCa: true,
          cas: [{ path: "/host/corp.pem", digest: DIGEST_A }],
        },
        `python:${version}`,
      );

      expect(plan.environment.REQUESTS_CA_BUNDLE).toBe("/etc/lando/certs/ca-bundle.pem");
      expect(plan.environment.SSL_CERT_FILE).toBe("/etc/lando/certs/ca-bundle.pem");
    },
  );

  test("preserves an authored Python SSL certificate file when CA injection is active", async () => {
    const plan = await composeSecurityPlan(
      {
        injectCa: true,
        cas: [{ path: "/host/corp.pem", digest: DIGEST_A }],
      },
      "python:3.15",
      { SSL_CERT_FILE: "/app/certs/python.pem" },
    );

    expect(plan.environment.REQUESTS_CA_BUNDLE).toBe("/etc/lando/certs/ca-bundle.pem");
    expect(plan.environment.SSL_CERT_FILE).toBe("/app/certs/python.pem");
  });

  test("omits the Requests CA bundle from Python services without injected CA material", async () => {
    const plan = await composeSecurityPlan({}, "python:3.12");

    expect(plan.environment.REQUESTS_CA_BUNDLE).toBeUndefined();
  });

  test("omits the Requests CA bundle from unregistered Python service ids", async () => {
    const plan = await composeSecurityPlan(
      {
        injectCa: true,
        cas: [{ path: "/host/corp.pem", digest: DIGEST_A }],
      },
      "python:9.9",
    );

    expect(plan.environment.REQUESTS_CA_BUNDLE).toBeUndefined();
  });

  for (const serviceType of ["node:22", "php:8.3", "ruby:3.3", "go:1.27"]) {
    test(`does not add the Python-specific CA environment to ${serviceType}`, async () => {
      const plan = await composeSecurityPlan(
        {
          injectCa: true,
          cas: [{ path: "/host/corp.pem", digest: DIGEST_A }],
        },
        serviceType,
      );

      expect(plan.environment.REQUESTS_CA_BUNDLE).toBeUndefined();
    });
  }

  test("adds the local root to the service's trust store after each container is created", async () => {
    const plan = await composeSecurityPlan({ localCaTrust: true });

    expect(plan.mounts).toEqual([]);
    expect(buildStepsFor(plan)).toEqual([
      {
        id: "lando.security:local-ca-trust",
        phase: "app",
        command: ["sh", "-c", expect.any(String)],
        user: "root",
      },
    ]);
    const [step] = localCaSteps(plan);
    expect(step?.advisory).toMatchObject({ code: "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED" });
    expect(step?.advisory?.remediation).toContain("$LANDO_LOCAL_CA_CERT");
  });

  test("keeps CA bundle environment stable across host materialization paths", async () => {
    const before = await composeSecurityPlan({
      injectCa: true,
      cas: [{ path: "/host/cache/corp.pem", digest: DIGEST_A }],
    });
    const after = await composeSecurityPlan({
      injectCa: true,
      cas: [{ path: "/host/archive/corp.pem", digest: DIGEST_A }],
    });

    expect(caEnvironment(before)).toEqual(caEnvironment(after));
  });
});

const pem = (label: string): string =>
  `-----BEGIN CERTIFICATE-----\n${Buffer.from(label).toString("base64")}\n-----END CERTIFICATE-----\n`;

const CERTIFICATE_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----\n/gu;

/** The certificates a bundle holds, in a stable order, so equality also proves each appears once. */
const certificatesIn = (bundle: string): ReadonlyArray<string> =>
  [...(bundle.replaceAll("\r\n", "\n").match(CERTIFICATE_BLOCK) ?? [])].sort();

const PUBLIC_ROOTS = [pem("public-root-1"), pem("public-root-2")];
const LANDO_CA_BUNDLE = "/etc/lando/certs/ca-bundle.pem";

interface TrustStoreImage {
  /** Files the image ships, keyed by their path in the image. */
  readonly files: Readonly<Record<string, string>>;
  /** Symbolic links the image ships, keyed by their path in the image, to targets inside the image. */
  readonly links?: Readonly<Record<string, string>>;
  /** Trust-store tools on the image's PATH, as shell bodies that see the image root as $IMAGE_ROOT. */
  readonly tools: Readonly<Record<string, string>>;
}

/** Appends every local CA file to the system bundle, as the Debian and Alpine tool does. */
const DEBIAN_UPDATE_CA_CERTIFICATES =
  'for ca in "$IMAGE_ROOT"/usr/local/share/ca-certificates/*.crt; do cat "$ca"; echo; done >> "$IMAGE_ROOT/etc/ssl/certs/ca-certificates.crt"';

/** Re-encodes every anchor with LF line endings under a label comment, as p11-kit does. */
const FEDORA_UPDATE_CA_TRUST =
  '[ "$1" = extract ] || exit 2; for ca in "$IMAGE_ROOT"/etc/pki/ca-trust/source/anchors/*.crt; do echo "# injected"; awk \'{sub(/\\r$/,"");print}\' "$ca"; done >> "$IMAGE_ROOT/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem"';

/**
 * Runs the planned trust-store build step the way an image build does: each CA is already at its
 * planned image path, and the step runs with only the image's own tools. The image is a temp
 * directory, so the step's absolute image paths are re-rooted under it.
 */
const runTrustStoreStep = async (
  image: TrustStoreImage,
  cas: ReadonlyArray<string>,
  /** Public roots a later step installs, running the trust-store tool's hooks as the package does. */
  installedLater?: string,
) => {
  const root = await mkdtemp(join(tmpdir(), "lando-trust-store-"));
  try {
    const bin = join(root, "bin");
    await mkdir(bin);
    for (const tool of ["awk", "cat", "chmod", "cp", "mkdir", "mv"]) {
      const host = Bun.which(tool);
      if (host === null) throw new Error(`${tool} is required to run the trust-store step`);
      await symlink(host, join(bin, tool));
    }
    for (const [name, body] of Object.entries(image.tools)) {
      await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
      await chmod(join(bin, name), 0o755);
    }
    const sources = new Map(cas.map((ca, index) => [`/host/ca-${index}.pem`, ca]));
    const plan = await composeSecurityPlan({
      injectCa: true,
      cas: [...sources.keys()].map((path, index) => ({ path, digest: String(index).repeat(64) })),
    });
    const files = new Map(Object.entries(image.files));
    for (const mount of plan.mounts) {
      const ca = mount.type === "bind" ? sources.get(mount.source) : undefined;
      if (ca !== undefined) files.set(String(mount.target), ca);
    }
    for (const [path, content] of files) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
    for (const [path, target] of Object.entries(image.links ?? {})) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await symlink(join(root, target), join(root, path));
    }
    const step = buildStepsFor(plan).find((candidate) => candidate.id === "lando.security:trust-store");
    if (typeof step?.command !== "string") throw new Error("expected a shell trust-store step");
    const child = Bun.spawn(
      ["/bin/sh", "-c", step.command.replaceAll(/(?<![\w.-])\/(etc|usr)\//gu, `${root}/$1/`)],
      { env: { PATH: bin, IMAGE_ROOT: root }, stdout: "pipe", stderr: "pipe" },
    );
    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (installedLater !== undefined) {
      const system = join(root, "etc/ssl/certs/ca-certificates.crt");
      await mkdir(dirname(system), { recursive: true });
      await writeFile(system, installedLater);
      const hooks = join(root, "etc/ca-certificates/update.d");
      for (const hook of await readdir(hooks)) {
        // run-parts, which both distributions use, skips any other name.
        if (!/^[A-Za-z0-9_-]+$/u.test(hook)) continue;
        await Bun.spawn([join(hooks, hook)], { env: { PATH: bin } }).exited;
      }
    }
    const bundle = await readFile(join(root, LANDO_CA_BUNDLE), "utf8").catch(() => undefined);
    return { exitCode, stderr, certificates: bundle === undefined ? undefined : certificatesIn(bundle) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe.skipIf(process.platform === "win32")("lando.security trust-store build step", () => {
  test("publishes the image's public roots with each injected CA once on a Debian or Alpine image", async () => {
    // Given: one CA file without a trailing newline and one file carrying two CAs.
    const corporate = pem("corporate-root").trimEnd();
    const team = `${pem("team-root")}${pem("team-issuing")}`;

    // When
    const result = await runTrustStoreStep(
      {
        files: { "/etc/ssl/certs/ca-certificates.crt": PUBLIC_ROOTS.join("") },
        tools: { "update-ca-certificates": DEBIAN_UPDATE_CA_CERTIFICATES },
      },
      [corporate, team],
    );

    // Then
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(result.certificates).toEqual(certificatesIn([...PUBLIC_ROOTS, `${corporate}\n`, team].join("")));
  });

  test("publishes the image's public roots with each injected CA once on a Fedora-family image", async () => {
    // Given: a CA file checked out with CRLF line endings, which the image tool re-encodes.
    const corporate = pem("corporate-root");

    // When
    const result = await runTrustStoreStep(
      {
        files: { "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem": PUBLIC_ROOTS.join("") },
        tools: { "update-ca-trust": FEDORA_UPDATE_CA_TRUST },
      },
      [corporate.replaceAll("\n", "\r\n")],
    );

    // Then
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(result.certificates).toEqual(certificatesIn([...PUBLIC_ROOTS, corporate].join("")));
  });

  test("keeps an injected CA the image tool left out of the system bundle", async () => {
    // Given: a tool that reads its anchors from a directory Lando does not populate.
    const corporate = pem("corporate-root");

    // When
    const result = await runTrustStoreStep(
      {
        files: { "/etc/ssl/ca-bundle.pem": PUBLIC_ROOTS.join("") },
        tools: { "update-ca-certificates": ":" },
      },
      [corporate],
    );

    // Then
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(result.certificates).toEqual(certificatesIn([...PUBLIC_ROOTS, corporate].join("")));
  });

  test("publishes the injected CAs alone on an image with no public roots", async () => {
    // Given: an image whose trust-store tool succeeds but which ships no system bundle.
    const corporate = pem("corporate-root");
    const team = `${pem("team-root")}${pem("team-issuing")}`;

    // When
    const result = await runTrustStoreStep({ files: {}, tools: { "update-ca-certificates": ":" } }, [
      corporate,
      team,
    ]);

    // Then
    expect(result.exitCode).toBe(0);
    expect(result.certificates).toEqual(certificatesIn([corporate, team].join("")));
  });

  test("publishes the bundle on an image without a trust-store tool, such as postgres", async () => {
    // Given
    const corporate = pem("corporate-root");

    // When
    const bare = await runTrustStoreStep({ files: {}, tools: {} }, [corporate]);
    const withRoots = await runTrustStoreStep(
      { files: { "/etc/ssl/certs/ca-certificates.crt": PUBLIC_ROOTS.join("") }, tools: {} },
      [corporate],
    );

    // Then
    expect([bare.exitCode, withRoots.exitCode]).toEqual([0, 0]);
    expect(bare.certificates).toEqual(certificatesIn(corporate));
    expect(withRoots.certificates).toEqual(certificatesIn([...PUBLIC_ROOTS, corporate].join("")));
  });

  test("adds the public roots a later step installs to the bundle", async () => {
    const corporate = pem("corporate-root");

    const result = await runTrustStoreStep(
      { files: {}, tools: {} },
      [corporate],
      [...PUBLIC_ROOTS, corporate].join(""),
    );

    expect(result.exitCode).toBe(0);
    expect(result.certificates).toEqual(certificatesIn([...PUBLIC_ROOTS, corporate].join("")));
  });

  test("fails instead of dropping public roots it cannot read", async () => {
    // Given: the system bundle path is present but its target is missing.
    const result = await runTrustStoreStep(
      {
        files: {},
        links: { "/etc/ssl/certs/ca-certificates.crt": "/etc/ssl/certs/missing.pem" },
        tools: { "update-ca-certificates": ":" },
      },
      [pem("corporate-root")],
    );

    // Then
    expect(result.exitCode).not.toBe(0);
  });
});

const LOCAL_ROOT = pem("lando-local-root");

/**
 * Runs the planned local-root app step the way exec runs it in a created container: the root is
 * bound at its planned path and the step sees only the image's own tools.
 */
const runLocalCaStep = async (image: TrustStoreImage) => {
  const root = await mkdtemp(join(tmpdir(), "lando-local-ca-step-"));
  try {
    const bin = join(root, "bin");
    await mkdir(bin);
    for (const tool of ["awk", "cat", "cp", "mkdir", "mv"]) {
      const host = Bun.which(tool);
      if (host === null) throw new Error(`${tool} is required to run the local CA step`);
      await symlink(host, join(bin, tool));
    }
    for (const [name, body] of Object.entries(image.tools)) {
      await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
      await chmod(join(bin, name), 0o755);
    }
    const files = { ...image.files, "/etc/lando/certs/lando-local-ca.pem": LOCAL_ROOT };
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
    const [step] = localCaSteps(await composeSecurityPlan({ localCaTrust: true }));
    if (step === undefined) throw new Error("expected the local CA step");
    const [shell, flag, script] = step.command;
    const child = Bun.spawn(
      [
        shell === "sh" ? "/bin/sh" : shell,
        flag,
        script.replaceAll(/(?<![\w.-])\/(etc|usr)\//gu, `${root}/$1/`),
      ],
      { env: { PATH: bin, IMAGE_ROOT: root }, stdout: "pipe", stderr: "pipe" },
    );
    const exitCode = await child.exited;
    const read = (path: string) => readFile(join(root, path), "utf8").then(certificatesIn, () => undefined);
    return {
      exitCode,
      system: await read("/etc/ssl/certs/ca-certificates.crt"),
      anchors: await read("/etc/pki/ca-trust/source/anchors/lando-local-ca.crt"),
      bundle: await read(LANDO_CA_BUNDLE),
      trustInput: await read("/usr/local/share/ca-certificates/lando-local-ca.crt"),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe.skipIf(process.platform === "win32")("lando.security local root app step", () => {
  test("adds the local root to the system trust store on a Debian or Alpine image", async () => {
    const result = await runLocalCaStep({
      files: { "/etc/ssl/certs/ca-certificates.crt": PUBLIC_ROOTS.join("") },
      tools: { "update-ca-certificates": DEBIAN_UPDATE_CA_CERTIFICATES },
    });

    expect(result.exitCode).toBe(0);
    expect(result.system).toEqual(certificatesIn([...PUBLIC_ROOTS, LOCAL_ROOT].join("")));
    expect(result.bundle).toBeUndefined();
  });

  test("adds the local root as a trust anchor on a Fedora-family image", async () => {
    const result = await runLocalCaStep({
      files: { "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem": PUBLIC_ROOTS.join("") },
      tools: { "update-ca-trust": FEDORA_UPDATE_CA_TRUST },
    });

    expect(result.exitCode).toBe(0);
    expect(result.anchors).toEqual(certificatesIn(LOCAL_ROOT));
  });

  test.each([
    ["with a trust-store tool", { "update-ca-certificates": ":" }],
    ["without a trust-store tool", {}],
  ])("adds the local root to the injected CA bundle an image %s built", async (_image, tools) => {
    const corporate = pem("corporate-root");
    const result = await runLocalCaStep({
      files: { [LANDO_CA_BUNDLE]: [...PUBLIC_ROOTS, corporate].join("") },
      tools,
    });

    expect(result.exitCode).toBe(0);
    expect(result.bundle).toEqual(certificatesIn([...PUBLIC_ROOTS, corporate, LOCAL_ROOT].join("")));
  });

  test("succeeds without touching the image on an image without a trust-store tool", async () => {
    const result = await runLocalCaStep({
      files: { "/etc/ssl/certs/ca-certificates.crt": PUBLIC_ROOTS.join("") },
      tools: {},
    });

    expect(result.exitCode).toBe(0);
    expect(result.system).toEqual(certificatesIn(PUBLIC_ROOTS.join("")));
    expect(result.trustInput).toBeUndefined();
  });

  test("fails, so Lando warns, when the image's trust-store tool fails", async () => {
    const result = await runLocalCaStep({
      files: { "/etc/ssl/certs/ca-certificates.crt": PUBLIC_ROOTS.join("") },
      tools: { "update-ca-certificates": "echo 'read-only file system' >&2; exit 1" },
    });

    expect(result.exitCode).not.toBe(0);
  });
});
