import { expect, test } from "bun:test";

import { redactHelpText } from "../../src/cli/help-catalog.ts";
import { cyan, dim } from "../../src/cli/help-style.ts";

const both = async (decorated: string) => ({
  plain: await redactHelpText(decorated, false),
  styled: await redactHelpText(decorated, true),
});

test("a page without secrets keeps its decoration, and loses only that when undecorated", async () => {
  const page = `${dim("FLAGS")}\n  ${cyan("--region=<value>")}${dim(" Region name.")}`;
  expect(await both(page)).toEqual({ plain: "FLAGS\n  --region=<value> Region name.", styled: page });
});

test("a masked value leaves no color open on its line or the lines around it", async () => {
  const { plain, styled } = await both(
    `${dim("Log in.\nUse password=hunter2")}\n  ${cyan("--region=<value>")}${dim(" Region name.")}`,
  );
  expect(plain).toBe("Log in.\nUse password=[redacted]\n  --region=<value> Region name.");
  expect(styled).toBe(
    `\x1b[2mLog in.\n\x1b[0mUse password=[redacted]\n  ${cyan("--region=<value>")}${dim(" Region name.")}`,
  );
});

test("color codes inside an authored secret do not expose it", async () => {
  const { plain, styled } = await both(dim("Set token=\x1b[31mhunter2\x1b[0m first."));
  expect(plain).toBe("Set token=[redacted] first.");
  expect(Bun.stripANSI(styled)).toBe(plain);
});

test("prose that starts with a secret-like label is kept in a row", async () => {
  const { plain, styled } = await both(`  ${cyan("--user=<value>")}${dim(" Password: ask your team.")}`);
  expect(plain).toBe("  --user=<value> Password: ask your team.");
  expect(Bun.stripANSI(styled)).toBe(plain);
});
