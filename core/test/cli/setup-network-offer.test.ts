import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestRuntimeProvider, makeTestDownloader, makeTestInteractionService } from "@lando/core/testing";
import { CommandWarnings, makeCommandWarnings } from "@lando/engine/services/command-warnings";
import * as LandoConfigService from "@lando/engine/services/config";
import * as Events from "@lando/engine/services/event-service";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { layerWith as httpClientLayerWith } from "@lando/http-client/live";
import { InteractionCancelledError } from "@lando/sdk/errors";
import { type GlobalConfig, ProviderId } from "@lando/sdk/schema";
import {
  ConfigService,
  Downloader,
  InteractionService,
  type InteractionServiceShape,
  type ProviderSetupOptions,
  RuntimeProviderRegistry,
  SshService,
} from "@lando/sdk/services";
import { makeMintingCertificateAuthority, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Exit, Layer, Schema, type Scope } from "effect";

import { setupSpec } from "../../src/cli/command-specs/meta-setup.ts";
import { SetupResultSchema } from "../../src/cli/commands/setup/setup-inputs.ts";
import { HostCaRoots } from "../../src/cli/commands/setup/setup-network-ca.ts";
import { CliInvocation, processInvocationDefaults } from "../../src/runtime/invocation-context.ts";
import { acquireInterceptingProxy } from "../_support/intercepting-proxy.ts";

const HOST_ONLY = {
  "skip-provider": true,
  "skip-proxy": true,
  "skip-install-ca": true,
  "skip-shell-integration": true,
  "skip-file-sync": true,
};

const publicCa = makeMintingCertificateAuthority({ rootName: "Public Root" });
const corporateCa = makeMintingCertificateAuthority({ rootName: "Example Corp Root CA" });
const developerCa = makeMintingCertificateAuthority({ rootName: "mkcert developer" });
const rootPem = (ca: typeof publicCa) => Effect.map(ca.root, ({ certificate }) => certificate);

interface Scenario {
  readonly config?: string;
  /** Written as a config.d layer, which overrides config.yml. */
  readonly configLayer?: string;
  readonly env?: Record<string, string>;
  readonly flags?: Record<string, boolean>;
  /** Answers by prompt name; absent when the run has no terminal. */
  readonly answers?: Record<string, boolean | "cancel">;
  readonly trusted?: ReadonlyArray<string>;
  readonly fetch?: typeof fetch;
}

/** Runs setup in throwaway roots, with only the injected certificate authorities, and loads the config it left. */
const runSetup = (scenario: Scenario) =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "lando-network-offer-"))),
      (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
    );
    const userConfRoot = join(root, "conf");
    yield* Effect.promise(async () => {
      await mkdir(join(userConfRoot, "config.d"), { recursive: true });
      if (scenario.config !== undefined) await writeFile(join(userConfRoot, "config.yml"), scenario.config);
      if (scenario.configLayer !== undefined)
        await writeFile(join(userConfRoot, "config.d", "10-company.yml"), scenario.configLayer);
    });
    const configLayer = LandoConfigService.layerWith({
      env: {},
      sources: { user: true, env: false },
      rootOverrides: {
        home: root,
        userConfRoot,
        userDataRoot: join(root, "data"),
        userCacheRoot: join(root, "cache"),
        systemPluginRoot: join(root, "system"),
      },
    });
    const questions: Array<{ readonly message: string; readonly default: boolean | undefined }> = [];
    const interaction: InteractionServiceShape = {
      ...makeTestInteractionService().service,
      isInteractive: Effect.succeed(scenario.answers !== undefined),
      confirm: ({ name, message, default: fallback }) =>
        Effect.gen(function* () {
          questions.push({ message, default: fallback });
          const answer = scenario.answers?.[name ?? ""];
          if (answer === undefined) throw new Error(`unexpected question: ${name}`);
          if (answer === "cancel") {
            return yield* Effect.fail(
              new InteractionCancelledError({ message: "Cancelled.", remediation: "Rerun." }),
            );
          }
          return answer;
        }),
    };
    const providerNetworks: ProviderSetupOptions["tls"][] = [];
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      setup: ({ tls }: ProviderSetupOptions) =>
        Effect.sync(() => {
          providerNetworks.push(tls);
        }),
    };
    /** What services built before setup asked read from the config in each later step. */
    const laterConfigs: Record<string, GlobalConfig> = {};
    const laterServices = Layer.unwrap(
      Effect.gen(function* () {
        const { load } = yield* ConfigService;
        const record = (step: string) =>
          Effect.gen(function* () {
            laterConfigs[step] = yield* Effect.orDie(load);
          });
        return Layer.mergeAll(
          Layer.succeed(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              list: Effect.succeed([ProviderId.make("lando")]),
              select: () => Effect.as(record("provider"), provider),
            }),
          ),
          Layer.succeed(SshService, {
            id: "host",
            setup: () => record("ssh"),
            getAgentSocket: () => Effect.die("unused"),
          }),
        );
      }),
    );
    const warnings = makeCommandWarnings();
    const downloader = yield* makeTestDownloader();
    const publicRoot = yield* rootPem(publicCa);
    const exit = yield* setupSpec
      .run({
        flags: { ...HOST_ONLY, ...scenario.flags },
        // The computer trusts the network already; its real trust store must not decide the test.
        _networkProbe: () => Effect.void,
      })
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SetupResultSchema)),
        Effect.provideService(CommandWarnings, warnings),
        Effect.provideService(HostCaRoots, {
          bundled: () => [publicRoot],
          trusted: () => [publicRoot, ...(scenario.trusted ?? [])],
        }),
        Effect.provideService(CliInvocation, {
          ...processInvocationDefaults,
          env: { HOME: root, XDG_CONFIG_HOME: join(root, "xdg"), ...scenario.env },
        }),
        Effect.provide(
          Layer.mergeAll(
            laterServices,
            BunFileSystem.layer,
            Events.layer,
            Layer.succeed(Downloader, downloader.service),
            Layer.succeed(InteractionService, interaction),
            httpClientLayerWith(scenario.fetch === undefined ? {} : { fetch: scenario.fetch }),
          ),
        ),
        Effect.provide(configLayer),
        Effect.exit,
      );
    const config = yield* Effect.flatMap(ConfigService, ({ load }) => load).pipe(Effect.provide(configLayer));
    const caFile = (config.tls?.ca?.certs ?? []).find((path) => path.startsWith(join(userConfRoot, "certs")));
    return {
      exit,
      config,
      questions,
      providerNetworks,
      laterConfigs,
      warnings: yield* warnings.list,
      caFile,
      savedPem: caFile === undefined ? undefined : yield* Effect.promise(() => readFile(caFile, "utf8")),
      wroteCerts: existsSync(join(userConfRoot, "certs")),
    };
  });

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

const CA_QUESTION =
  'This network re-signs HTTPS with "Example Corp Root CA". This computer trusts it, but containers don\'t. Let your apps and image builds trust it too?';

describe("setup on a network that re-signs HTTPS", () => {
  /** Setup behind a proxy that signs with the corporate CA, on a computer that trusts it and one other CA. */
  const behindInterceptor = (scenario: Scenario = {}, certificateHost?: string) =>
    Effect.gen(function* () {
      const proxy = yield* acquireInterceptingProxy(
        corporateCa,
        certificateHost === undefined ? {} : { certificateHost },
      );
      const trusted = [yield* rootPem(developerCa), yield* rootPem(corporateCa)];
      const result = yield* runSetup({ trusted, env: { HTTPS_PROXY: proxy.url }, ...scenario });
      return { ...result, tunnels: proxy.tunnels };
    });

  test("saves the CA that signs the network's certificates when the person agrees", async () => {
    const result = await run(behindInterceptor({ answers: { "setup-network-ca": true } }));

    expect(result.exit).toMatchObject({ _tag: "Success", value: { caInheritConfigured: true } });
    expect(result.questions).toEqual([{ message: CA_QUESTION, default: true }]);
    expect(result.config.tls?.ca?.certs).toEqual([result.caFile ?? "no saved CA"]);
    expect(result.savedPem).toBe(await run(rootPem(corporateCa)));
    expect(result.warnings).toEqual([]);
  });

  test("keeps the CA files already configured, and later setup steps trust the new CA", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-network-offer-ca-"));
    try {
      const existing = join(root, "other.pem");
      await writeFile(existing, await run(rootPem(developerCa)));
      const result = await run(
        behindInterceptor({
          config: `tls:\n  ca:\n    certs:\n      - ${existing}\n`,
          flags: { yes: true, "skip-provider": false },
        }),
      );

      expect(result.exit._tag).toBe("Success");
      expect(result.questions).toEqual([]);
      expect(result.config.tls?.ca?.certs).toEqual([existing, result.caFile ?? "no saved CA"]);
      expect(result.providerNetworks[0]?.ca?.certs).toEqual([existing, result.caFile ?? "no saved CA"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("services that loaded their config earlier use the new CA in the same run", async () => {
    const result = await run(behindInterceptor({ flags: { yes: true, "skip-shell-integration": false } }));

    expect(result.exit._tag).toBe("Success");
    const certs = [result.caFile ?? "no saved CA"];
    expect(result.laterConfigs.provider?.tls?.ca?.certs).toEqual(certs);
    expect(result.laterConfigs.ssh?.tls?.ca?.certs).toEqual(certs);
  });

  test("stops asking the network once it has found the CA", async () => {
    const others = await run(
      Effect.forEach(Array.from({ length: 40 }), () => rootPem(makeMintingCertificateAuthority())),
    );
    const result = await run(
      behindInterceptor({ trusted: [await run(rootPem(corporateCa)), ...others], flags: { yes: true } }),
    );

    expect(result.caFile).toBeDefined();
    expect(result.tunnels.length).toBeLessThan(others.length);
  });

  test("changes nothing when the person declines", async () => {
    const result = await run(behindInterceptor({ answers: { "setup-network-ca": false } }));

    expect(result.exit._tag).toBe("Success");
    expect(result.config.tls?.ca?.certs ?? []).toEqual([]);
    expect(result.wroteCerts).toBe(false);
    expect(result.warnings).toEqual([]);
  });

  test("changes nothing when the person cancels the question", async () => {
    const result = await run(behindInterceptor({ answers: { "setup-network-ca": "cancel" } }));

    expect(Exit.isFailure(result.exit)).toBe(true);
    expect(result.config.tls?.ca?.certs ?? []).toEqual([]);
    expect(result.wroteCerts).toBe(false);
  });

  test("reports the CA and changes nothing when it cannot ask", async () => {
    const result = await run(behindInterceptor());

    expect(result.exit._tag).toBe("Success");
    expect(result.wroteCerts).toBe(false);
    expect(result.warnings).toMatchObject([
      {
        code: "LANDO_NETWORK_CA_NOT_SHARED",
        remediation: expect.stringContaining("`lando setup --yes`"),
        context: { ca: "Example Corp Root CA" },
      },
    ]);
  });

  test("says which file to edit when another config file replaces the saved list", async () => {
    const result = await run(
      behindInterceptor({ configLayer: "tls:\n  ca:\n    certs: []\n", flags: { yes: true } }),
    );

    expect(result.exit).toMatchObject({ _tag: "Success", value: { caInheritConfigured: false } });
    expect(result.config.tls?.ca?.certs).toEqual([]);
    expect(result.warnings).toMatchObject([
      {
        code: "LANDO_NETWORK_CA_NOT_SHARED",
        remediation: expect.stringContaining("Another config file replaces tls.ca.certs"),
      },
    ]);
  });

  test("makes one request and stays quiet when a configured CA already verifies the network", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-network-offer-ca-"));
    try {
      const configured = join(root, "corp.pem");
      await writeFile(configured, await run(rootPem(corporateCa)));
      const result = await run(
        behindInterceptor({ config: `tls:\n  ca:\n    certs:\n      - ${configured}\n` }),
      );

      expect(result.exit._tag).toBe("Success");
      expect(result.config.tls?.ca?.certs).toEqual([configured]);
      expect(result.warnings).toEqual([]);
      expect(result.tunnels).toEqual(["github.com:443"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("sends no request when services are set not to trust host CAs", async () => {
    const result = await run(
      behindInterceptor({ config: "serviceDefaults:\n  tls:\n    ca:\n      inherit: false\n" }),
    );

    expect(result.exit._tag).toBe("Success");
    expect(result.tunnels).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  test("a dry run sends no request", async () => {
    const result = await run(behindInterceptor({ flags: { "dry-run": true } }));

    expect(result.exit._tag).toBe("Success");
    expect(result.tunnels).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  test("stays quiet when the certificate is for another host, as behind a captive portal", async () => {
    const result = await run(behindInterceptor({}, "portal.example"));

    expect(result.exit._tag).toBe("Success");
    expect(result.warnings).toEqual([]);
  });

  test("stays quiet when no CA this computer trusts signed the certificate", async () => {
    const result = await run(
      Effect.flatMap(rootPem(developerCa), (pem) =>
        behindInterceptor({ trusted: [pem, "not a certificate"] }),
      ),
    );

    expect(result.exit._tag).toBe("Success");
    expect(result.warnings).toEqual([]);
  });

  test("prints a hostile CA name without control or invisible characters", async () => {
    const hostile = makeMintingCertificateAuthority({ rootName: `Evil\u001b[2J\u202e${"A".repeat(300)}` });
    const result = await run(
      Effect.gen(function* () {
        const proxy = yield* acquireInterceptingProxy(hostile);
        return yield* runSetup({
          trusted: [yield* rootPem(hostile)],
          env: { HTTPS_PROXY: proxy.url },
          answers: { "setup-network-ca": false },
        });
      }),
    );

    const [question] = result.questions;
    expect(question?.message).toContain('"Evil\\u001b[2JAAA');
    expect(question?.message).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(question?.message.length).toBeLessThan(300);
  });
});

test("setup stays quiet on a network that does not re-sign HTTPS", async () => {
  const result = await run(
    Effect.gen(function* () {
      const proxy = yield* acquireInterceptingProxy(publicCa);
      const setup = yield* runSetup({
        trusted: [yield* rootPem(corporateCa)],
        env: { HTTPS_PROXY: proxy.url },
        answers: {},
      });
      return { ...setup, tunnels: proxy.tunnels };
    }),
  );

  expect(result.exit._tag).toBe("Success");
  expect(result.questions).toEqual([]);
  expect(result.tunnels).toEqual(["github.com:443"]);
});

test("setup stays quiet offline", async () => {
  const offline = (() =>
    Promise.reject(Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" }))) as never;
  const result = await run(
    Effect.flatMap(rootPem(corporateCa), (pem) => runSetup({ trusted: [pem], fetch: offline, answers: {} })),
  );

  expect(result.exit._tag).toBe("Success");
  expect(result.questions).toEqual([]);
  expect(result.warnings).toEqual([]);
});

describe("setup on a computer that uses a proxy", () => {
  const reachable = (() => Promise.resolve(new Response(null, { status: 200 }))) as unknown as typeof fetch;
  const withProxy = (url: string, scenario: Scenario = {}) =>
    run(runSetup({ env: { HTTPS_PROXY: url, HTTP_PROXY: url }, fetch: reachable, ...scenario }));
  const PLAIN = "http://proxy.corp.example:8080";
  const SECRET = "http://alice:hunter2@proxy.corp.example:8080";
  const inherit = (result: Awaited<ReturnType<typeof withProxy>>) =>
    result.config.serviceDefaults?.outboundProxy?.inherit;

  test.each([true, false])("saves the answer %p, so the next setup does not ask", async (answer) => {
    const result = await withProxy(PLAIN, { answers: { "setup-network-proxy": answer } });

    expect(result.exit._tag).toBe("Success");
    expect(result.questions).toEqual([
      {
        message:
          "This computer uses the proxy proxy.corp.example:8080. Let your apps' containers use it too?",
        default: true,
      },
    ]);
    expect(inherit(result)).toBe(answer);
  });

  test("warns about credentials without showing them, and defaults to no", async () => {
    const result = await withProxy(SECRET, { answers: { "setup-network-proxy": true } });

    expect(result.questions).toEqual([
      {
        message:
          "This computer uses the proxy proxy.corp.example:8080. Its URL includes a username or password, which containers could read. Let your apps' containers use it too?",
        default: false,
      },
    ]);
    expect(inherit(result)).toBe(true);
  });

  test("--yes shares a proxy without credentials", async () => {
    const result = await withProxy(PLAIN, { flags: { yes: true, "skip-shell-integration": false } });

    expect(inherit(result)).toBe(true);
    expect(result.laterConfigs.ssh?.serviceDefaults).toEqual(result.config.serviceDefaults);
    expect(result.warnings).toEqual([]);
  });

  test.each([
    { name: "--yes with credentials", url: SECRET, flags: { yes: true } },
    { name: "no terminal", url: PLAIN, flags: {} },
  ])("$name reports the command and changes nothing", async ({ url, flags }) => {
    const result = await withProxy(url, { flags });

    expect(result.exit._tag).toBe("Success");
    expect(inherit(result)).toBeUndefined();
    expect(result.warnings).toMatchObject([
      {
        code: "LANDO_PROXY_NOT_SHARED",
        remediation: expect.stringContaining("`lando config set serviceDefaults.outboundProxy.inherit true`"),
        context: { proxy: "proxy.corp.example:8080" },
      },
    ]);
    expect(JSON.stringify(result.warnings)).not.toMatch(/alice|hunter2/u);
  });

  test.each([
    {
      name: "someone already decided",
      url: PLAIN,
      config: "serviceDefaults:\n  outboundProxy:\n    inherit: false\n",
    },
    { name: "the proxy listens on this computer only", url: "http://localhost:3128", config: "" },
  ])("does not ask when $name", async ({ url, config }) => {
    const result = await withProxy(url, { config, answers: {} });

    expect(result.exit._tag).toBe("Success");
    expect(result.questions).toEqual([]);
    expect(result.warnings).toEqual([]);
  });
});
