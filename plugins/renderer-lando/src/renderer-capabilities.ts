import {
  RENDERER_CAPABILITIES_COLOR,
  RENDERER_CAPABILITIES_NONE,
  RENDERER_CAPABILITIES_TTY,
  type RendererNarrationIO,
} from "@lando/sdk/renderer";

export const capabilitiesForIO = (io: RendererNarrationIO) => {
  if (io.isTTY === true) return Object.freeze({ ...RENDERER_CAPABILITIES_TTY, color: io.noColor !== true });
  if (io.forceColor === true && io.noColor !== true) return RENDERER_CAPABILITIES_COLOR;
  return RENDERER_CAPABILITIES_NONE;
};
