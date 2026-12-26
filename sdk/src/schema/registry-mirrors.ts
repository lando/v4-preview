import { Schema } from "effect";
import { indexedPropertyNameCheck, propertyNameCheckedRecord } from "./property-name-check.ts";
import { userNamedKeys } from "./user-named-keys.ts";

// ============================================================================
// Registry mirrors the Lando runtime tries before a registry itself
// ============================================================================

const LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
// Image references treat a first segment as a host only when it has a dot, has a port, or is localhost.
const REGISTRY_HOST = `(?:localhost|${LABEL}(?:\\.${LABEL})+|${LABEL}(?=:))(?::[0-9]{1,5})?`;
const DOCKER_HUB_API_HOST = "(?:index\\.docker\\.io|registry-1\\.docker\\.io)";

const REGISTRY_NAME_PATTERN = new RegExp(`^(?!${DOCKER_HUB_API_HOST}$)${REGISTRY_HOST}$`, "u");
const DOCKER_HUB_API_PATTERN = new RegExp(`^${DOCKER_HUB_API_HOST}$`, "u");
const REGISTRY_MIRROR_PATTERN = new RegExp(
  `^(?:https?:\\/\\/)?${REGISTRY_HOST}(?:\\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*$`,
  "u",
);

const RegistryMirror = Schema.String.check(
  Schema.isPattern(REGISTRY_MIRROR_PATTERN, {
    message:
      "Expected a mirror such as mirror.gcr.io or registry.example.com:5000/dockerhub, without credentials, a tag, or a trailing slash. Start it with http:// only when the mirror does not use HTTPS.",
  }),
).annotate({
  identifier: "RegistryMirror",
  title: "Registry Mirror",
  description:
    "Host, optional port, and optional path of a registry mirror, such as mirror.gcr.io. It is reached over HTTPS unless it starts with http://.",
});

export const RegistryMirrors = propertyNameCheckedRecord(
  Schema.Record(
    Schema.String,
    Schema.Array(RegistryMirror).check(
      Schema.isMinLength(1, { message: "List at least one mirror, or remove this registry." }),
    ),
  ).annotate(userNamedKeys),
  indexedPropertyNameCheck(REGISTRY_NAME_PATTERN, (key) =>
    DOCKER_HUB_API_PATTERN.test(key)
      ? "Write docker.io for Docker Hub. Images name it that way."
      : "Expected the registry host an image name starts with, such as docker.io, ghcr.io, or registry.example.com:5000, without a scheme or path.",
  ),
).annotate({
  identifier: "RegistryMirrors",
  title: "Registry Mirrors",
  description:
    "Mirrors to try, in order, before each registry. Keys are registry hosts such as docker.io; values are lists of mirrors.",
});
export type RegistryMirrors = typeof RegistryMirrors.Type;
