import { describe, expect, test } from "bun:test";
import { captureCommandWarnings } from "@lando/engine/services/command-warnings";
import * as Events from "@lando/engine/services/event-service";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { Effect, Layer } from "effect";
import { compiledCommandInputFromArgv } from "../../../src/cli/command-input.ts";
import { openSpec } from "../../../src/cli/command-specs/app-lifecycle.ts";
import { openOptionsFromInput, warnMaskedUrl } from "../../../src/cli/commands/open.ts";
import { joinOpenPath, validateOpenSelection } from "../../../src/cli/commands/open-input.ts";

describe("joinOpenPath", () => {
  test.each([
    ["https://web.test", "/user/login", "https://web.test/user/login"],
    ["https://web.test:8443/docs", "/user/login", "https://web.test:8443/docs/user/login"],
    ["https://web.test/docs/", "/user/login/", "https://web.test/docs/user/login/"],
    ["https://web.test/docs", "/", "https://web.test/docs/"],
    ["https://web.test/docs", "/?a=1", "https://web.test/docs/?a=1"],
    ["https://mail.test", "/#/inbox", "https://mail.test/#/inbox"],
    ["http://localhost:49152", "/item;x=1", "http://localhost:49152/item;x=1"],
    ["https://web.test", "/a%20b%2Fc", "https://web.test/a%20b%2Fc"],
    ["https://web.test", "/foo bar/café?q=a b", "https://web.test/foo%20bar/caf%C3%A9?q=a%20b"],
    ["https://web.test/docs", "/.. ", "https://web.test/docs/..%20"],
  ])("%s + %s", (url, path, expected) => {
    expect(joinOpenPath(url, path)).toBe(expected);
  });
});

describe("--path validation", () => {
  test.each([
    "/",
    "/user/login",
    "/foo%20bar",
    "/foo:bar",
    "/item;x=1",
    "/a%2fb",
    "/.well-known/security.txt",
    "/...",
    "/#/../x",
    "/?next=../x",
  ])("accepts %j", (path) => {
    expect(validateOpenSelection({ path })).toBeUndefined();
  });

  test.each([
    ["empty", ""],
    ["no leading slash", "canary/login"],
    ["full URL", "https://user:canary@evil.example"],
    ["protocol-relative host", "//evil.example/canary"],
    ["backslash host", "/\\evil.example/canary"],
    ["encoded backslash", "/foo%5Ccanary"],
    ["control character", "/foo\ncanary"],
    ["encoded NUL", "/canary%00"],
    ["parent segment", "/foo/../canary"],
    ["trailing current segment", "/canary/."],
    ["encoded parent segment", "/%2e%2E/canary"],
    ["parent segment with a parameter", "/..;x/canary"],
    ["parent segment before an encoded slash", "/..%2fcanary"],
    ["parent segment after an encoded slash", "/canary%2F.."],
  ])("rejects %s without echoing it", (_label, path) => {
    const error = validateOpenSelection({ path });
    expect(error).toBeInstanceOf(CommandInputValidationError);
    expect(error).toMatchObject({ target: "app:open", field: "path", kind: "flag", reason: "invalid" });
    expect(JSON.stringify(error)).not.toContain("canary");
  });

  test("the command spec checks --path from argv and passes it on beside a hostname", () => {
    const input = (path: string) =>
      compiledCommandInputFromArgv("app:open", ["docs.app.lndo.site", "--path", path]);
    expect(openSpec.validateInput?.(input("/a/../b"))).toMatchObject({ field: "path" });
    expect(openSpec.validateInput?.(input("/user/login"))).toBeUndefined();
    expect(openOptionsFromInput(input("/user/login"))).toMatchObject({
      hostname: "docs.app.lndo.site",
      path: "/user/login",
    });
  });
});

test.each([
  ["printed", "?token=canary", ["LANDO_OPEN_URL_MASKED"]],
  ["headless-degraded", "?token=canary", ["LANDO_OPEN_URL_MASKED"]],
  ["printed", "?page=2", []],
  ["opened", "?token=canary", []],
] as const)("a %s URL with %s warns %j", async (launch, query, codes) => {
  const url = `https://web.test/reset${query}`;
  const { warnings } = await Effect.runPromise(
    captureCommandWarnings(
      warnMaskedUrl({
        app: "web",
        launch,
        targets: [{ service: "web", hostname: "web.test", scheme: "https", url }],
      }),
    ).pipe(Effect.provide([Events.layerRuntime, Layer.succeed(RedactionService, makeRedactionService())])),
  );
  expect(warnings.map(({ code }) => code)).toEqual([...codes]);
  expect(JSON.stringify(warnings)).not.toContain("canary");
});
