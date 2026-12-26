import { describe, expect, test } from "bun:test";
import { withCliOutputSelections } from "@lando/engine/runtime/cli-options";
import { planRedactionValues } from "@lando/redaction/plan-values";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { displayWidth, stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { sha256Hex } from "@lando/sdk/digest";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortNumber,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { uiRows, uiSection } from "@lando/sdk/ui";
import { Effect, Layer, Schema } from "effect";
import { formatBugReport } from "../../src/cli/bug-report.ts";
import { SetupNetworkTrustError } from "../../src/cli/commands/setup-network-trust.ts";
import { renderStartAppResult } from "../../src/cli/commands/start-result.ts";
import { runWithRendererHandling, uiDocumentResult } from "../../src/cli/renderer-boundary.ts";
import { connections } from "./connection-fixtures";

const planService = (
  name: string,
  extra: {
    readonly environment?: ServicePlan["environment"];
    readonly extensions?: Readonly<Record<string, unknown>>;
    readonly connection?: {
      readonly family: "mysql" | "mariadb" | "postgres" | "mongodb" | "mssql";
      readonly port: number;
      readonly creds: {
        readonly user: string;
        readonly password: string;
        readonly database: string;
        readonly rootPassword?: string;
      };
    };
  } = {},
) =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "test",
    environment: extra.environment ?? {},
    extensions: extra.extensions ?? {},
    ...(extra.connection === undefined
      ? {}
      : { connection: { ...extra.connection, port: PortNumber.make(extra.connection.port) } }),
  });

const decodePlan = (
  services: Readonly<Record<string, ReturnType<typeof planService>>>,
  committedLiteralDigests?: AppPlan["committedLiteralDigests"],
) =>
  makeAppPlanFixture({
    id: AppId.make("proof"),
    name: "proof",
    slug: "proof",
    root: AbsolutePath.make("/tmp/proof"),
    services,
    ...(committedLiteralDigests === undefined ? {} : { committedLiteralDigests }),
  });

const registerPlanTiers = (plan: AppPlan) =>
  Effect.gen(function* () {
    const redaction = yield* RedactionService;
    const values = planRedactionValues(plan);
    yield* redaction.registerValues(values.substring);
    yield* redaction.registerValues(values.wholeToken, { match: "whole-token" });
    return values;
  });

test("collected plan credentials preserve package names while masking distinct passwords and camelCase env", async () => {
  const plan = decodePlan({
    mariadb: planService("mariadb", {
      connection: {
        family: "mariadb",
        port: 3306,
        creds: { user: "magento", password: "magento", database: "magento" },
      },
      environment: { MARIADB_USER: "magento", MARIADB_PASSWORD: "magento", MARIADB_DATABASE: "magento" },
    }),
    appserver: planService("appserver", {
      environment: { DB_PASSWORD: "distinct-private-password", stripeSecretKey: "sk_test_canary" },
    }),
  });
  const io = createBufferedRendererIO();
  await runWithRendererHandling(
    Effect.gen(function* () {
      yield* registerPlanTiers(plan);
      return "mage-os/magento-coding-standard --magento-init-params distinct-private-password sk_test_canary";
    }),
    {
      runtime: RedactionService.layer,
      rendererMode: "plain",
      io,
      render: (result) => result,
      formatError: ({ error }) => String(error),
      setExitCode: (code) => expect(code).toBe(0),
    },
  );
  expect(io.stdout().trim()).toBe(
    "mage-os/magento-coding-standard --magento-init-params [redacted] [redacted]",
  );
  expect(io.stderr()).toBe("");
});

test("registry whole-token password masks bare password while wordpress-seo stays intact without result tokens", async () => {
  const plan = decodePlan(
    {
      db: planService("db", {
        environment: { DB_PASSWORD: "wordpress", API_TOKEN: "substring-private" },
      }),
    },
    [sha256Hex("wordpress")],
  );
  const values = planRedactionValues(plan);
  expect(values.wholeToken).toEqual(["wordpress"]);
  expect(values.substring).toEqual(["substring-private"]);

  const io = createBufferedRendererIO();
  await runWithRendererHandling(
    Effect.gen(function* () {
      yield* registerPlanTiers(plan);
      // No result redactionTokens: registry tiers alone must protect both modes.
      return [
        "PASSWORD=wordpress",
        "wp-content/plugins/wordpress-seo",
        "prefix-substring-private-suffix",
      ].join("\n");
    }),
    {
      runtime: RedactionService.layer,
      rendererMode: "plain",
      io,
      render: (result) => result,
      formatError: ({ error }) => String(error),
      setExitCode: (code) => expect(code).toBe(0),
    },
  );
  expect(io.stdout().trim()).toBe(
    ["PASSWORD=[redacted]", "wp-content/plugins/wordpress-seo", "prefix-[redacted]-suffix"].join("\n"),
  );
  expect(io.stderr()).toBe("");
});

const redactionLayer = Layer.effect(
  RedactionService,
  Effect.gen(function* () {
    const service = yield* RedactionService;
    yield* service.registerValues(["topsecret", "proxypass"]);
    return service;
  }),
).pipe(Layer.provide(RedactionService.layer));

describe("runWithRendererHandling redaction", () => {
  test("redacts formatted failure diagnostics", async () => {
    const io = createBufferedRendererIO();
    await runWithRendererHandling(Effect.fail(new Error("boom")), {
      runtime: redactionLayer,
      rendererMode: "plain",
      io,
      formatError: () => "formatted topsecret diagnostic",
      setExitCode: () => undefined,
    });

    expect(io.stderr()).toContain("[redacted]");
    expect(io.stderr()).not.toContain("topsecret");
  });
  test("keeps a canonical report's diagnostic label while masking a registered value", async () => {
    // Given a canonical formatter that already redacts each field it prints.
    const io = createBufferedRendererIO();
    const error = {
      _tag: "UnknownCommandError",
      message: "Unknown command.",
      remediation: "Run lando help.",
      commandToken: "app:list:share",
      note: "topsecret",
    };
    // When
    await runWithRendererHandling(Effect.fail(error), {
      runtime: redactionLayer,
      rendererMode: "plain",
      io,
      formatError: (failure, redactor) =>
        formatBugReport({
          ...failure,
          redactor,
          context: { commandId: "cli:unknown-command" },
          rendererMode: "plain",
        }),
      formatErrorAlreadyRedacted: true,
      setExitCode: () => undefined,
    });
    // Then the report's own diagnostic label stays readable and the registered value masks.
    expect(io.stderr()).toContain("commandToken: app:list:share");
    expect(io.stderr()).not.toContain("topsecret");
  });
  test("redacts proxy credentials embedded in SetupNetworkTrustError diagnostics", async () => {
    const io = createBufferedRendererIO();
    const failure = new SetupNetworkTrustError({
      kind: "proxy-authentication",
      message: "Proxy http://user:proxypass@proxy.local:3128 rejected authentication",
      remediation: "Update http://user:proxypass@proxy.local:3128 credentials.",
    });

    await runWithRendererHandling(Effect.fail(failure), {
      runtime: redactionLayer,
      rendererMode: "plain",
      io,
      formatError: ({ error }) => {
        const setupError = error as SetupNetworkTrustError;
        return `${setupError.message} ${setupError.remediation}`;
      },
      setExitCode: () => undefined,
    });

    expect(io.stderr()).toContain("[redacted]");
    expect(io.stderr()).not.toContain("proxypass");
  });

  test("redacts diagnostics when the runtime layer fails before the command runs", async () => {
    const io = createBufferedRendererIO();
    const previous = process.env.BUN_AUTH_TOKEN;
    process.env.BUN_AUTH_TOKEN = "outersecret7";
    try {
      const failingRuntime = Layer.effect(
        RedactionService,
        Effect.fail("boot failed with outersecret7"),
      ) as unknown as Layer.Layer<never, string>;

      await runWithRendererHandling(Effect.succeed("unreached"), {
        runtime: failingRuntime,
        rendererMode: "plain",
        io,
        formatError: ({ error }) => String(error),
        setExitCode: () => undefined,
      });
    } finally {
      if (previous === undefined) {
        process.env.BUN_AUTH_TOKEN = undefined;
      } else {
        process.env.BUN_AUTH_TOKEN = previous;
      }
    }

    expect(io.stderr()).toContain("[redacted]");
    expect(io.stderr()).not.toContain("outersecret");
  });

  test("renders decoded results with the machine secret-named-field rule", async () => {
    // Given a decoded result the command renders as text, with no registered values.
    const io = createBufferedRendererIO();
    // When
    await runWithRendererHandling(
      Effect.succeed({ password: "hunter2", note: "free text", secretRedaction: true }),
      {
        runtime: RedactionService.layer,
        rendererMode: "plain",
        resultSchema: Schema.Struct({
          password: Schema.String,
          note: Schema.String,
          secretRedaction: Schema.Boolean,
        }),
        io,
        render: (result) => `${result.password} ${result.note} ${String(result.secretRedaction)}`,
        formatError: ({ error }) => String(error),
        setExitCode: () => undefined,
      },
    );
    // Then
    expect(io.stdout()).toBe("[redacted] free text true\n");
  });

  test("keeps rendering a result when the command declares no result schema", async () => {
    // Given the fallback empty result schema applies to a shape it cannot describe.
    const io = createBufferedRendererIO();
    // When
    await runWithRendererHandling(Effect.succeed({ stdout: "plain text" }), {
      runtime: RedactionService.layer,
      rendererMode: "plain",
      io,
      render: (result) => result.stdout,
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    });
    // Then
    expect(io.stdout()).toBe("plain text\n");
  });

  test("redacts exact result tokens from plain command output", async () => {
    const io = createBufferedRendererIO();
    const secret = "bare-tooling-password";

    await runWithRendererHandling(Effect.succeed({ stdout: secret, redactionTokens: [secret] }), {
      runtime: Layer.empty,
      rendererMode: "plain",
      io,
      redactionTokens: (result) => result.redactionTokens,
      render: (result) => result.stdout,
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    });

    expect(io.stdout()).toContain("[redacted]");
    expect(io.stdout()).not.toContain(secret);
  });

  test("masks a multi-line value in rendered output without hiding lines after an unbalanced quote", async () => {
    // Given saved build output lines, rendered as plain text the way `lando logs --build` joins them.
    const io = createBufferedRendererIO();
    const lines = [
      'web stdout: RUN echo "token=" > f',
      "web stdout: public-line",
      'web stdout: next "quote"',
      'web stdout: password="first',
      "multi-line-canary",
      'last"',
      "web stdout: after-line",
    ];

    // When
    await runWithRendererHandling(Effect.succeed({ lines }), {
      runtime: Layer.empty,
      rendererMode: "plain",
      io,
      render: (result) => result.lines.join("\n"),
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    });

    // Then
    expect(io.stdout()).toBe(
      [
        'web stdout: RUN echo "token=" > f',
        "web stdout: public-line",
        'web stdout: next "quote"',
        "web stdout: password=[redacted]",
        "web stdout: after-line",
        "",
      ].join("\n"),
    );
  });

  test("masks a value that a field leaves open behind a value that spans lines", async () => {
    // Given one field whose first mask changes how the quotes after it pair up.
    const field = `token: "a\nb" "/secret="hunter2`;
    const io = createBufferedRendererIO();
    await runWithRendererHandling(Effect.succeed({ field, next: "ok" }), {
      runtime: RedactionService.layer,
      rendererMode: "plain",
      io,
      render: (result) => `log: ${result.field}\nnext: ${result.next}`,
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    });
    // Then no part of the open value prints, and the next field does.
    expect(io.stdout()).toBe('log: token: "[redacted]" "/secret=[redacted]\nnext: ok\n');
  });

  test("masks a result token that spans two rendered lines", async () => {
    // Given a registered value that the renderer splits across two result lines.
    const io = createBufferedRendererIO();
    const lines = ["web stdout: before split-first", "split-second after"];

    // When
    await runWithRendererHandling(Effect.succeed({ lines }), {
      runtime: Layer.empty,
      rendererMode: "plain",
      io,
      redactionTokens: () => ["split-first\nsplit-second"],
      render: (result) => result.lines.join("\n"),
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    });

    // Then
    expect(io.stdout()).toBe("web stdout: before [redacted] after\n");
  });

  test("redacts exact result tokens from JSON command output", async () => {
    const io = createBufferedRendererIO();
    const secret = "bare-tooling-token";

    await runWithRendererHandling(Effect.succeed({ stdout: secret, redactionTokens: [secret] }), {
      runtime: Layer.empty,
      rendererMode: "plain",
      resultFormat: "json",
      resultSchema: Schema.Struct({ stdout: Schema.String }),
      io,
      redactionTokens: (result) => result.redactionTokens,
      render: (result) => result.stdout,
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    });

    expect(io.stdout()).toContain("[redacted]");
    expect(io.stdout()).not.toContain(secret);
  });

  test("masks a multi-line value in undecorated text rendered for a styled stdout", async () => {
    // Given a command that joins output lines itself, rendered where stdout is styled
    const io = createBufferedRendererIO({ stdoutIsTTY: false, colorMode: "always" });
    const lines = ['web stdout: password="first', "multi-line-canary", 'last"', "web stdout: after-line"];

    // When
    await runWithRendererHandling(Effect.succeed({ lines }), {
      runtime: Layer.empty,
      rendererMode: "lando",
      io,
      render: (result) => result.lines.join("\n"),
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    });

    // Then
    expect(io.stdout()).toBe("web stdout: password=[redacted]\nweb stdout: after-line\n");
  });

  test("does not splice redaction into painted SGR on a decorated TTY", async () => {
    const io = createBufferedRendererIO({ isTTY: true, stdoutIsTTY: true, terminalColumns: 80 });
    // Probe the old post-paint path: a redactor that would turn ESC[32m into
    // ESC[[redacted]m if decorated TTY still called redactString after paint.
    const csiParamProbeLayer = Layer.succeed(
      RedactionService,
      RedactionService.of({
        ...makeRedactionService(),
        payloadValues: () => Effect.succeed(() => ({ substring: [], wholeToken: [] })),
        forProfile: () =>
          Effect.succeed({
            redactString: (text: string) => text.split("32").join("[redacted]"),
            redactPrefix: (text: string) => ({ text: text.split("32").join("[redacted]"), open: undefined }),
            redactValue: (value: unknown) => value,
          }),
      }),
    );
    await withCliOutputSelections(() =>
      runWithRendererHandling(
        Effect.succeed({
          title: "SETUP",
          subtitle: "complete",
          tone: "ok" as const,
          sections: [
            uiSection("runtime", [uiRows([{ label: "provider", tone: "ok" as const, value: "lando" }])]),
          ],
        }),
        {
          runtime: csiParamProbeLayer,
          rendererMode: "lando",
          io,
          render: (doc) => uiDocumentResult(doc),
          formatError: ({ error }) => String(error),
          setExitCode: () => undefined,
        },
      ),
    );

    const out = io.stdout();
    const ESC = String.fromCharCode(27);
    expect(out).toContain(`${ESC}[32m`);
    expect(out.replace(new RegExp(`${ESC}\\[[0-9;]*[A-Za-z]`, "g"), "")).not.toContain("]m");
    expect(out).not.toContain("[redacted]m");
  });
});

test("start command hints remain usable when a secret explicitly matches the CLI name", async () => {
  const customSecret = "private-start-canary";
  const plan = decodePlan({
    database: planService("database", {
      environment: { MARIADB_PASSWORD: "lando", API_TOKEN: customSecret },
    }),
  });
  const values = planRedactionValues(plan);
  expect(values.substring).not.toContain("lando");
  expect(values.substring).toContain(customSecret);
  const io = createBufferedRendererIO({
    isTTY: true,
    terminalColumns: 100,
    stdoutIsTTY: true,
    stdoutColumns: 100,
  });
  await runWithRendererHandling(
    Effect.gen(function* () {
      yield* registerPlanTiers(plan);
      // Explicit override of the CLI name stays substring so hints stay usable after redaction.
      yield* (yield* RedactionService).registerValues(["lando"]);
      return {
        app: customSecret,
        servicesStarted: [
          {
            name: "lando",
            state: "running" as const,
            connections: connections([`https://${customSecret}.test`]),
            routes: [],
          },
        ],
      };
    }),
    {
      runtime: RedactionService.layer,
      rendererMode: "lando",
      io,
      command: "app:start",
      render: renderStartAppResult,
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    },
  );
  const output = stripAnsi(io.stdout());
  expect(output).toContain("lando info");
  expect(output).toContain("lando logs");
  expect(output).toContain("lando exec <service> -- <command>");
  expect(output).toContain("[redacted] is ready");
  expect(output).toContain("[redacted]  running");
  expect(output).not.toContain(customSecret);
  expect(output).not.toContain("[redacted] info");
  expect(io.stderr()).toBe("");
  for (const line of io.stdout().split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(100);
});
