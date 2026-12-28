import { dockerDigestPattern } from "./docker-hub-registry.ts";

export const TOOLBOX_IMAGE_PATH = "core/src/recipes/builtin/toolbox/image.ts";
/** Reviewed update policy: point releases within this Debian family only. */
const TOOLBOX_DEBIAN_FAMILY = "12";

export class ToolboxImageUpdateError extends Error {
  override readonly name = "ToolboxImageUpdateError";
}

const toolboxTagPattern = new RegExp(`^${TOOLBOX_DEBIAN_FAMILY}\\.(\\d+)-slim$`, "u");
export type ToolboxImagePin = { readonly tag: string; readonly digest: string };

export const toolboxImageRef = (pin: ToolboxImagePin): string => `debian:${pin.tag}@${pin.digest}`;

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
const refPattern = /^debian:([^@]+)@([^@]+)$/u;

export const parseToolboxImagePin = (source: string): ToolboxImagePin => {
  const ref = imagePattern.exec(source)?.[1];
  const [, tag, digest] = (ref === undefined ? null : refPattern.exec(ref)) ?? [];
  if (
    tag === undefined ||
    digest === undefined ||
    !toolboxTagPattern.test(tag) ||
    !dockerDigestPattern.test(digest)
  ) {
    throw new ToolboxImageUpdateError(
      `toolbox/image.ts must pin debian:${TOOLBOX_DEBIAN_FAMILY}.x-slim with an immutable SHA-256 digest.`,
    );
  }
  return { tag, digest };
};

export const readToolboxImagePin = async (path: string): Promise<ToolboxImagePin> =>
  parseToolboxImagePin(await Bun.file(path).text());

/** Rewrites only the image reference, leaving the rest of the reviewed source untouched. */
export const renderToolboxImagePin = (source: string, pin: ToolboxImagePin): string => {
  parseToolboxImagePin(source);
  toolboxTagPointRelease(pin.tag);
  if (!dockerDigestPattern.test(pin.digest)) {
    throw new ToolboxImageUpdateError("Refusing to write a Toolbox pin with a malformed digest.");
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
        : `Debian ${candidate.tag} index rebuilt under the same tag`;
    lines.push(
      `- ${change}.`,
      `- Image: \`${toolboxImageRef(candidate)}\``,
      `- Index digest: \`${candidate.digest}\``,
      "- Verified exactly one linux/amd64 and one linux/arm64 image in the index, and that each child manifest matches its named digest.",
      "- The bundled recipe snapshot was regenerated with the new reference.",
      "- Both architectures must start the pinned image and pass a one-shot Bash exec before publication.",
    );
  }
  lines.push("");
  return lines.join("\n");
};
