import {
  RENDERER_CAPABILITIES_COLOR,
  RENDERER_CAPABILITIES_NONE,
  RENDERER_CAPABILITIES_TTY,
  type RendererNarrationIO,
  streamStyle,
} from "@lando/sdk/renderer";

export const capabilitiesForIO = (io: RendererNarrationIO) => {
  const { color } = streamStyle(io.isTTY === true, io.colorMode);
  if (io.isTTY === true) return Object.freeze({ ...RENDERER_CAPABILITIES_TTY, color });
  return color ? RENDERER_CAPABILITIES_COLOR : RENDERER_CAPABILITIES_NONE;
};
