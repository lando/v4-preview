import { describe, expect, test } from "bun:test";
import { joinOpenPath } from "@lando/engine/operations/open-targets";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { REDACTED } from "@lando/sdk/secrets";
import { Cause, Effect, Exit, Layer } from "effect";
import { compiledCommandInputFromArgv } from "../../../src/cli/command-input.ts";
import { openSpec } from "../../../src/cli/command-specs/app-lifecycle.ts";
import { type OpenAppResult, hideSecretPath, openOptionsFromInput } from "../../../src/cli/commands/open.ts";
import { validateOpenSelection } from "../../../src/cli/commands/open-input.ts";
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
      target: "docs.app.lndo.site",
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

  const settle = (launch: OpenAppResult["launch"], path: string, secret: string) => {
    const service = makeRedactionService();
    return Effect.runPromiseExit(
      service
        .registerValues([secret])
        .pipe(
          Effect.andThen(
            hideSecretPath(result(launch, joinOpenPath("https://web.test/docs", path)), { path }),
          ),
          Effect.provideService(RedactionService, service),
        ),
    );
  };

  // The URL serializer's spelling of a secret is neither the raw value nor its full encoding.
  const knownSecrets = [
    ["s3cr3t/canary", "reset?t=s3cr3t%2Fcanary"],
    ["docs/canary", "canary"],
    ["p@ss canary", "reset?t=p@ss canary"],
    ["p@ss canary", "reset/p@ss%20canary?bad=%zz"],
    ["p@ss canary", "reset?t=p%40ss+canary"],
    ["pä:canary", "reset#t=pä:canary"],
    ["back\\slash@canary", "reset/back\\slash@canary"],
  ] as const;

  test.each(knownSecrets)("holding the known secret %j as %j is refused", async (secret, path) => {
    for (const launch of ["printed", "headless-degraded"] as const) {
      const exit = await settle(launch, path, secret);
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
        _tag: "CommandInputValidationError",
        field: "path",
        reason: "masked",
      });
      expect(JSON.stringify(exit)).not.toContain("canary");
    }
  });

  test.each(knownSecrets)("is hidden once the browser has it: %j as %j", async (secret, path) => {
    const exit = await settle("opened", path, secret);
    expect(exit).toMatchObject({ value: { targets: [{ url: `https://web.test/${REDACTED}` }] } });
  });

  test("without a known secret is returned whole", async () => {
    const exit = await settle("printed", "reset?token=abc123", "s3cr3t/canary");
    expect(exit).toMatchObject({
      value: { targets: [{ url: "https://web.test/docs/reset?token=abc123" }] },
    });
  });
});
