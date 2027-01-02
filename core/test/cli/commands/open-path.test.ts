import { describe, expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { Cause, Effect, Exit, Layer } from "effect";
import { compiledCommandInputFromArgv } from "../../../src/cli/command-input.ts";
import { openSpec } from "../../../src/cli/command-specs/app-lifecycle.ts";
import {
  type OpenAppResult,
  openOptionsFromInput,
  requirePrintablePath,
} from "../../../src/cli/commands/open.ts";
import { joinOpenPath, validateOpenSelection } from "../../../src/cli/commands/open-input.ts";
import { renderBuiltInHumanResult } from "../../../src/cli/human-result-render.ts";

describe("joinOpenPath", () => {
  test.each([
    ["https://web.test", "user/login", "https://web.test/user/login"],
    ["https://web.test", "/user/login", "https://web.test/user/login"],
    ["https://web.test:8443/docs", "user/login", "https://web.test:8443/docs/user/login"],
    ["https://web.test/docs/", "/user/login/", "https://web.test/docs/user/login/"],
    ["https://web.test/docs", "", "https://web.test/docs/"],
    ["https://web.test/docs", "?a=1", "https://web.test/docs/?a=1"],
    ["https://mail.test", "#/inbox", "https://mail.test/#/inbox"],
    ["http://localhost:49152", "item;x=1", "http://localhost:49152/item;x=1"],
    ["https://web.test", "a%20b%2Fc", "https://web.test/a%20b%2Fc"],
    ["https://web.test", "foo bar/café?q=a b", "https://web.test/foo%20bar/caf%C3%A9?q=a%20b"],
  ])("%s + %s", (url, path, expected) => {
    expect(joinOpenPath(url, path)).toBe(expected);
  });

  test.each([
    "//evil.example",
    "\\\\evil.example",
    "@evil.example",
    ":9@evil.example",
    "../../x",
    "\t//evil",
  ])("%j cannot leave the app's origin", (path) => {
    const url = new URL(joinOpenPath("https://web.test:8443/docs", path));
    expect([url.origin, url.username]).toEqual(["https://web.test:8443", ""]);
  });
});

describe("--path validation", () => {
  test.each([
    ["a full URL", "https://user:canary@evil.example/login", "only the part after the hostname"],
    ["a path Git Bash rewrote", "C:/Program Files/Git/user/canary", "Leave off the leading slash"],
    ["a fragment Git Bash rewrote", "#C:/Program Files/Git/canary", "Leave off the leading slash"],
  ])("explains %s without echoing it", (_label, path, remediation) => {
    const error = validateOpenSelection({ path });
    expect(error).toBeInstanceOf(CommandInputValidationError);
    expect(error).toMatchObject({ target: "app:open", field: "path", kind: "flag", reason: "invalid" });
    expect(error?.remediation).toContain(remediation);
    expect(JSON.stringify(error)).not.toContain("canary");
  });

  test("the command spec checks --path from argv and passes it on beside a hostname", () => {
    const input = (path: string) =>
      compiledCommandInputFromArgv("app:open", ["docs.app.lndo.site", "--path", path]);
    expect(openSpec.validateInput?.(input("https://app.lndo.site/x"))).toMatchObject({ field: "path" });
    expect(openSpec.validateInput?.(input("user/login"))).toBeUndefined();
    expect(openOptionsFromInput(input("user/login"))).toMatchObject({
      hostname: "docs.app.lndo.site",
      path: "user/login",
    });
  });
});

describe("a printed page URL", () => {
  const result = (launch: OpenAppResult["launch"], url: string): OpenAppResult => ({
    app: "web",
    launch,
    targets: [{ service: "web", hostname: "web.test", scheme: "https", url }],
  });
  const redaction = Layer.succeed(RedactionService, makeRedactionService());

  test.each([true, false])("shows what the caller typed (terminal: %s)", async (isTTY) => {
    const url = "https://web.test/reset?token=abc123&next=/a";
    const text = await Effect.runPromise(
      renderBuiltInHumanResult({
        value: result("printed", url),
        resultSchema: openSpec.resultSchema,
        render: (value, ctx) => openSpec.render?.(value, { flags: {} }, ctx),
        renderContext: {
          isTTY,
          mode: isTTY ? "lando" : "plain",
          format: "text",
          columns: 120,
          colorMode: "auto",
        },
        hostEnv: {},
        redactionTokens: [],
      }).pipe(Effect.provide(redaction)),
    );
    expect(JSON.stringify(text)).toContain(url);
  });

  test.each([
    ["printed", "reset?token=abc123", false],
    ["printed", "reset?t=s3cr3t%2Fcanary", true],
    ["headless-degraded", "reset?t=s3cr3t/canary", true],
    ["opened", "reset?t=s3cr3t/canary", false],
  ] as const)("%s with %s is refused: %s", async (launch, path, refused) => {
    const service = makeRedactionService();
    const exit = await Effect.runPromiseExit(
      service
        .registerValues(["s3cr3t/canary"])
        .pipe(
          Effect.andThen(requirePrintablePath(result(launch, `https://web.test/${path}`), { path })),
          Effect.provideService(RedactionService, service),
        ),
    );
    expect(Exit.isFailure(exit)).toBe(refused);
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: "CommandInputValidationError",
        field: "path",
        reason: "masked",
      });
      expect(Cause.pretty(exit.cause)).not.toContain("canary");
    }
  });
});
