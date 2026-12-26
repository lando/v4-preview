import { expect, test } from "bun:test";
import { taggedErrorJson } from "@lando/sdk/command-result";
import { AppIdCollisionError } from "@lando/sdk/errors";
import { Schema } from "effect";

const fields = {
  message: 'The app name "shop" is already used by the app in /home/me/shop.',
  appId: "shop",
  appRoot: "/home/me/shop-feature",
  ownerRoot: "/home/me/shop",
  resource: "container" as const,
  remediation: "Give this app its own name.",
};

test("AppIdCollisionError gives machine readers every fact it was raised with", () => {
  const error = new AppIdCollisionError({
    ...fields,
    ownerDataRoot: "/home/me/.lando-other",
    suggested: "shop-feature",
  });

  expect(taggedErrorJson(error)).toMatchObject({
    _tag: "AppIdCollisionError",
    ...fields,
    ownerDataRoot: "/home/me/.lando-other",
    suggested: "shop-feature",
  });
  expect(
    Schema.decodeUnknownSync(AppIdCollisionError)(Schema.encodeSync(AppIdCollisionError)(error)),
  ).toEqual(error);
});

test("AppIdCollisionError needs a remediation", () => {
  expect(() => new AppIdCollisionError({ ...fields, remediation: " " })).toThrow();
});
