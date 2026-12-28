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
  recovery: {
    kind: "rename",
    rename: {
      kind: "command",
      cwd: "/home/me/shop-feature",
      argv: ["lando", "app:config", "set", "name", "shop-feature", "--local"],
    },
  } as const,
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

test("only the local name write can be offered as a command", () => {
  const decode = Schema.decodeUnknownSync(AppIdCollisionError.fields.recovery);
  const rename = fields.recovery.rename;
  expect(decode(fields.recovery)).toEqual(fields.recovery);
  for (const argv of [
    rename.argv.slice(0, -1),
    ["lando", "destroy", "--volumes"],
    ["lando", "app:config", "set", "name", "--help", "--local"],
  ]) {
    expect(() => decode({ kind: "rename", rename: { ...rename, argv } })).toThrow();
  }
});

test("cleanup requires an operator choice and data-loss warning and cannot carry argv", () => {
  const decode = Schema.decodeUnknownSync(AppIdCollisionError.fields.recovery);
  const cleanup = { kind: "destroy-volumes", root: fields.appRoot, dataLoss: true } as const;
  const recovery = { kind: "pinned-data", requiresChoice: true, cleanup } as const;
  expect(decode(recovery)).toEqual(recovery);
  expect(() => decode({ ...recovery, requiresChoice: false })).toThrow();
  expect(() => decode({ ...recovery, cleanup: { ...cleanup, dataLoss: false } })).toThrow();
  expect(() => decode({ ...recovery, cleanup: { ...cleanup, argv: ["lando", "destroy"] } })).toThrow();
});
