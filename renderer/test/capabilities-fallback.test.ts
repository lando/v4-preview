import { describe, expect, test } from "bun:test";
import type { RendererIO } from "@lando/renderer/io";
import { makeJsonRenderer, makePlainRenderer, makeVerboseRenderer } from "@lando/renderer/runtime";
import { RENDERER_CAPABILITIES_COLOR, RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import type { ColorMode } from "@lando/sdk/schema";

const io = (isTTY: boolean, colorMode?: ColorMode): RendererIO => ({
  writeStdout: () => undefined,
  writeStderr: () => undefined,
  isTTY,
  ...(colorMode === undefined ? {} : { colorMode }),
});

describe("fallback renderer capabilities", () => {
  test("plain and json are always all-false", () => {
    for (const make of [makePlainRenderer, makeJsonRenderer])
      for (const terminal of [io(true), io(false), io(false, "always")])
        expect(make(terminal).capabilities).toEqual(RENDERER_CAPABILITIES_NONE);
  });

  test.each([
    [true, undefined, RENDERER_CAPABILITIES_COLOR],
    [true, "never", RENDERER_CAPABILITIES_NONE],
    [false, undefined, RENDERER_CAPABILITIES_NONE],
    [false, "always", RENDERER_CAPABILITIES_COLOR],
    [false, "never", RENDERER_CAPABILITIES_NONE],
  ] as const)(
    "verbose on isTTY=%p with color mode %p is color-only or all-false",
    (isTTY, mode, expected) => {
      expect(makeVerboseRenderer(io(isTTY, mode)).capabilities).toEqual(expected);
    },
  );
});
