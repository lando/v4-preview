import { describe, expect, test } from "bun:test";
import { LandofileShape } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const decode = (pages: unknown) =>
  Schema.decodeUnknownResult(LandofileShape)({ name: "shop", pages }, { onExcessProperty: "error" });

const problem = (pages: unknown): string => {
  const result = decode(pages);
  return Result.isFailure(result) ? String(result.failure) : "accepted";
};

describe("pages", () => {
  test("takes a path, or a service with an optional path", () => {
    const pages = {
      admin: "wp-admin/",
      login: "/user/login?next=/a#form",
      mail: { service: "mailpit" },
      "sign_up-2": { service: "web", path: "join" },
      "1st": "",
    };
    const decoded: unknown = Result.getOrThrow(decode(pages));
    expect(decoded).toEqual({ name: "shop", pages });
  });

  test.each(["docs.site", "-admin", "_admin", "my page", "", "*"])("refuses the name %j", (name) => {
    expect(problem({ [name]: "x" })).toContain("page name of letters, digits, hyphens, or underscores");
  });

  test.each([["https://shop.lndo.site/admin"], [{ service: "web", path: "HTTP://shop.lndo.site/admin" }]])(
    "explains a full URL: %j",
    (page) => {
      expect(problem({ admin: page })).toContain("Use only the part after the hostname.");
    },
  );

  test.each([[{ path: "admin/" }], [{ service: "web", url: "admin/" }], [7]])("refuses %j", (page) => {
    expect(Result.isFailure(decode({ admin: page }))).toBe(true);
  });
});
