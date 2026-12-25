import { expect, test } from "bun:test";
import { setActiveColorMode, withCliOutputSelections } from "@lando/engine/runtime/cli-options";

import { resolveInteractivePromptDriver } from "../../src/interaction/interactive-driver.ts";

test.each([
  [{}, false],
  [{ NO_COLOR: "" }, false],
  [{ NO_COLOR: "1" }, true],
  [{ NO_COLOR: "0" }, true],
  [{ TERM: "dumb" }, true],
  [{ LANDO_COLOR: "never" }, true],
  [{ LANDO_COLOR: "always", NO_COLOR: "1" }, false],
] as const)("passes the resolved color opt-out for %j", async (env, expected) => {
  // Given an invocation that has not resolved a color mode yet
  let received: boolean | undefined;
  // When
  await withCliOutputSelections(() =>
    resolveInteractivePromptDriver({
      isTTY: true,
      env,
      importRendererPlugin: async () => ({
        loadInteractivePromptDriver: async (options) => {
          received = options?.noColor;
          return { readRaw: async () => "answer" };
        },
      }),
    }),
  );
  // Then
  expect(received).toBe(expected);
});

test("CLI color opt-out overrides the environment", async () => {
  // Given a CLI invocation that resolved --color=never
  let received: boolean | undefined;
  // When
  await withCliOutputSelections(async () => {
    setActiveColorMode("never");
    await resolveInteractivePromptDriver({
      isTTY: true,
      env: { FORCE_COLOR: "1" },
      importRendererPlugin: async () => ({
        loadInteractivePromptDriver: async (options) => {
          received = options?.noColor;
          return { readRaw: async () => "answer" };
        },
      }),
    });
  });
  // Then
  expect(received).toBe(true);
});
