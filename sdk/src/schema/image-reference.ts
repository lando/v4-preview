import { Schema } from "effect";

// ============================================================================
// Pure OCI container image reference validation and Docker Hub normalization.
// ============================================================================

// Matches github.com/distribution/reference: [domain "/"] path [":" tag] ["@" digest].
// Disjoint character classes avoid backtracking while preserving DNS/IPv6 domains,
// lowercase repository paths, 1..128-char tags, and algorithm:hex digests.
const DOMAIN_LABEL = "[a-zA-Z0-9]+(?:-+[a-zA-Z0-9]+)*";
const DOMAIN = `(?:localhost(?::[0-9]+)?|${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})+(?::[0-9]+)?|${DOMAIN_LABEL}:[0-9]+|\\[[0-9a-fA-F:]+\\](?::[0-9]+)?)`;
const PATH_COMPONENT = "[a-z0-9]+(?:(?:\\.|__|_|-+)[a-z0-9]+)*";
const NAME_PATH = `${PATH_COMPONENT}(?:/${PATH_COMPONENT})*`;
const TAG = "[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}";
const DIGEST =
  "(?:sha256:[0-9a-fA-F]{64}|sha512:[0-9a-fA-F]{128}|(?!sha256:|sha512:)[a-zA-Z][a-zA-Z0-9]*(?:[-_+.][a-zA-Z][a-zA-Z0-9]*)*:[0-9a-fA-F]{32,})";

/**
 * Anchored OCI/Docker container image reference grammar (linear-time, no trailing newline).
 * The leading bounded lookahead caps the `[domain/]name` prefix at 255 characters across
 * both runtime validation and published JSON Schema.
 */
export const IMAGE_REFERENCE_PATTERN = new RegExp(
  `^(?=.{1,255}(?:(?![\\s\\S])|@|:(?!.*/)))(?:${DOMAIN}/)?${NAME_PATH}(?::${TAG})?(?:@${DIGEST})?(?![\\s\\S])`,
);

/** True when `ref` conforms to the OCI container image reference grammar. */
export const isValidImageReference = (ref: string): boolean => IMAGE_REFERENCE_PATTERN.test(ref);

export const ContainerImageReference = Schema.String.check(
  Schema.makeFilter(isValidImageReference, {
    expected:
      'a valid container image reference such as "nginx:1.27" or "ghcr.io/org/app:latest" (lowercase repository name, optional :tag or @digest)',
    message:
      'Expected a valid container image reference such as "nginx:1.27" or "ghcr.io/org/app:latest" (lowercase repository name, optional :tag or @digest).',
    "lando/issue-reason": "image.invalid-reference",
    toJsonSchema: () => ({ pattern: IMAGE_REFERENCE_PATTERN.source }),
  }),
);

export const canonicalImageReference = (ref: string): string => {
  const slash = ref.indexOf("/");
  const first = slash < 0 ? ref : ref.slice(0, slash);
  const explicitRegistry = slash >= 0 && (/[.:]/u.test(first) || first === "localhost");
  const registry = explicitRegistry ? first : "docker.io";
  const hub = ["docker.io", "index.docker.io", "registry-1.docker.io"].includes(registry);
  let name = explicitRegistry ? ref.slice(slash + 1) : ref;
  if (hub && !name.includes("/")) name = `library/${name}`;
  const tagged = name.slice(name.lastIndexOf("/") + 1).includes(":");
  const suffix = tagged || name.includes("@") ? "" : ":latest";
  return `${hub ? "docker.io" : registry}/${name}${suffix}`;
};

export const sameImageReference = (a: string, b: string): boolean =>
  canonicalImageReference(a) === canonicalImageReference(b);

/** The registry and repository an image reference names, without its tag or digest. */
export const canonicalImageRepository = (ref: string): string =>
  canonicalImageReference(ref).replace(/[:@][^/]*$/u, "");

/**
 * The same image at another version: registry, repository, and variant stay, and a digest goes because
 * it names the old version. Undefined when the tag, or a digest without one, doesn't say which variant
 * the image is, such as `lts`.
 */
export const imageReferenceWithVersion = (ref: string, version: string): string | undefined => {
  const [tagged = ref, digest] = ref.split("@");
  const [, repository = tagged, tag] = /^(.+):([^:/]+)$/u.exec(tagged) ?? [];
  if (tag === undefined) return digest === undefined ? `${repository}:${version}` : undefined;
  // Images such as pgvector's tag the version of the server they are built on.
  if (/(?:^|-)pg\d+(?:-|$)/u.test(tag))
    return `${repository}:${tag.replace(/(^|-)pg\d+(?=-|$)/u, `$1pg${version}`)}`;
  const variant =
    /^(?:\d+(?:\.\d+)*|latest)(-[\w.-]+)?$/u.exec(tag) ??
    /^()(?:alpine|bookworm|bullseye|trixie)[\d.]*$/u.exec(tag);
  if (variant === null) return undefined;
  return `${repository}:${version}${variant[1] === "" ? `-${tag}` : (variant[1] ?? "")}`;
};
