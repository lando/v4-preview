import { Schema } from "effect";

export const TOOLBOX_IMAGE_PATH = "core/src/recipes/builtin/toolbox/image.ts";
/** Reviewed update policy: point releases within this Debian family only. */
const TOOLBOX_DEBIAN_FAMILY = "12";

export class ToolboxImageUpdateError extends Error {
  override readonly name = "ToolboxImageUpdateError";
}

const toolboxTagPattern = new RegExp(`^${TOOLBOX_DEBIAN_FAMILY}\\.(\\d+)-slim$`, "u");
const toolboxDigestPattern = /^sha256:[a-f0-9]{64}$/u;
const ToolboxImagePin = Schema.Struct({
  tag: Schema.String.check(Schema.isPattern(toolboxTagPattern)),
  digest: Schema.optionalKey(Schema.String.check(Schema.isPattern(toolboxDigestPattern))),
});
export type ToolboxImagePin = typeof ToolboxImagePin.Type;

export const toolboxImageRef = (pin: ToolboxImagePin): string =>
  `debian:${pin.tag}${pin.digest === undefined ? "" : `@${pin.digest}`}`;

export const toolboxTagPointRelease = (tag: string): number => {
  const match = toolboxTagPattern.exec(tag);
  if (match === null) {
    throw new ToolboxImageUpdateError(
      `Toolbox tag ${tag} is not a Debian ${TOOLBOX_DEBIAN_FAMILY}.x-slim point release.`,
    );
  }
  return Number(match[1]);
};

/** Newest `12.x-slim` point-release tag, ignoring every other Debian tag shape. */
export const newestToolboxTag = (tags: readonly string[]): string | undefined =>
  tags
    .filter((tag) => toolboxTagPattern.test(tag))
    .sort((a, b) => toolboxTagPointRelease(b) - toolboxTagPointRelease(a))[0];

const imagePattern = /export const TOOLBOX_IMAGE =\s*"([^"]+)";/u;
const refPattern = new RegExp(
  `^debian:(${TOOLBOX_DEBIAN_FAMILY}\\.\\d+-slim)(?:@(sha256:[a-f0-9]{64}))?$`,
  "u",
);

export const parseToolboxImagePin = (source: string): ToolboxImagePin => {
  const ref = imagePattern.exec(source)?.[1];
  const match = ref === undefined ? null : refPattern.exec(ref);
  if (match === null || match[1] === undefined) {
    throw new ToolboxImageUpdateError(
      `toolbox/image.ts does not pin a debian:${TOOLBOX_DEBIAN_FAMILY}.x-slim image reference.`,
    );
  }
  return Schema.decodeUnknownSync(ToolboxImagePin)({
    tag: match[1],
    ...(match[2] === undefined ? {} : { digest: match[2] }),
  });
};

export const readToolboxImagePin = async (path: string): Promise<ToolboxImagePin> =>
  parseToolboxImagePin(await Bun.file(path).text());

/** Rewrites only the image reference, leaving the rest of the reviewed source untouched. */
export const renderToolboxImagePin = (source: string, pin: ToolboxImagePin): string => {
  parseToolboxImagePin(source);
  toolboxTagPointRelease(pin.tag);
  if (pin.digest === undefined) {
    throw new ToolboxImageUpdateError("Refusing to write a Toolbox pin without an immutable digest.");
  }
  if (!toolboxDigestPattern.test(pin.digest)) {
    throw new ToolboxImageUpdateError(`Refusing to write a Toolbox pin with malformed digest ${pin.digest}.`);
  }
  return source.replace(imagePattern, `export const TOOLBOX_IMAGE = "${toolboxImageRef(pin)}";`);
};

export const reportToolboxImageUpdate = (baseline: ToolboxImagePin, candidate: ToolboxImagePin): string => {
  const lines = ["# Toolbox recipe image update", ""];
  if (Bun.deepEquals(baseline, candidate)) {
    lines.push(`Toolbox image \`${toolboxImageRef(candidate)}\` is unchanged; the index was re-verified.`);
  } else {
    const change =
      baseline.tag !== candidate.tag
        ? `Debian point release ${baseline.tag} -> ${candidate.tag} (within the reviewed Debian ${TOOLBOX_DEBIAN_FAMILY} family)`
        : baseline.digest === undefined
          ? `Debian ${candidate.tag} pinned to its immutable multi-platform index digest`
          : `Debian ${candidate.tag} index rebuilt under the same tag`;
    lines.push(
      `- ${change}.`,
      `- Image: \`${toolboxImageRef(candidate)}\``,
      `- Index digest: \`${candidate.digest ?? "missing"}\``,
      "- Verified exactly one linux/amd64 and one linux/arm64 image in the index, and that each child manifest matches its named digest.",
      "- The bundled recipe snapshot was regenerated with the new reference.",
    );
  }
  lines.push("");
  return lines.join("\n");
};
