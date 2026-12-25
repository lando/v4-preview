import { Schema } from "effect";

import { layerMerge } from "./layer-merge.ts";
import { AbsolutePath, ContainerUser, PortablePath, ProviderId } from "./primitives.ts";

// ==== Provider artifacts
// Runtime image identities and reclamation requests.

export const ProviderArtifactRef = Schema.Struct({
  providerId: ProviderId.annotate({ description: "Provider holding the artifact." }),
  ref: Schema.String.annotate({ description: "Provider-local artifact name or image ID." }),
  digest: Schema.optionalKey(Schema.String).annotate({ description: "Artifact content digest, when known." }),
}).annotate({ description: "An artifact held by a runtime provider." });
export type ProviderArtifactRef = typeof ProviderArtifactRef.Type;

export const ArtifactSelector = Schema.Struct({
  labels: Schema.Record(Schema.String, Schema.String).annotate({
    description: "Labels that must all match the image.",
  }),
}).annotate({
  description:
    "Selects provider artifacts by matching every label. A build store's label also selects images that still hold one of the store's temporary build names.",
});
export type ArtifactSelector = typeof ArtifactSelector.Type;

export const ArtifactListing = Schema.Struct({
  id: Schema.String.annotate({ description: "Runtime image ID exactly as reported by the runtime." }),
  refs: Schema.Array(Schema.String).annotate({
    description:
      "Image names normalized to build-request tags, without docker.io/library/, localhost/, or :latest; excludes <none>:<none>.",
  }),
}).annotate({ description: "A runtime image and its normalized names." });
export type ArtifactListing = typeof ArtifactListing.Type;

export const ArtifactRemovalRequest = Schema.Struct({
  providerId: ProviderId.annotate({ description: "Provider holding the artifact." }),
  ref: Schema.String.annotate({ description: "Image name or runtime image ID to remove." }),
  pruneParents: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Allow removal of parents left dangling; absent or false keeps untagged parents.",
  }),
}).annotate({
  description: "Non-forced removal of a provider artifact with explicit parent-pruning intent.",
});
export type ArtifactRemovalRequest = typeof ArtifactRemovalRequest.Type;

// ==== Planned artifacts
// Artifact sources carried by service plans.

/**
 * Reference to a pre-built artifact (image, template, etc.) the provider
 * should pull rather than build.
 */
export const ArtifactRef = Schema.Struct({
  kind: Schema.Literal("ref"),
  /** Provider-specific identifier (image name, registry URL, OCI ref…). */
  ref: Schema.String,
  /** Optional digest for reproducibility. */
  digest: Schema.optionalKey(Schema.String),
  /**
   * Provenance. `build` marks an artifact the provider produced locally: it
   * exists in no registry, so bring-up never pulls it. Absent means a registry
   * reference.
   */
  origin: Schema.optionalKey(
    Schema.Literal("build").annotate({
      description:
        "Provenance of the referenced artifact. `build` marks a locally produced artifact that bring-up never pulls from a registry; absent means a registry reference.",
    }),
  ),
});
export type ArtifactRef = typeof ArtifactRef.Type;

/** What `RuntimeProvider.removeArtifact` did with the artifact it was asked to remove. */
export const ArtifactRemoval = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("removed").annotate({
      description: "The provider removed the artifact, or an intermediate artifact its build created.",
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("absent").annotate({ description: "The provider holds no artifact by that name." }),
  }),
  Schema.Struct({
    kind: Schema.Literal("in-use").annotate({
      description:
        "The provider kept the artifact because a container or another artifact still depends on it.",
    }),
    reason: Schema.String.annotate({
      description: "The runtime's explanation of what still uses the artifact.",
    }),
    containers: Schema.Array(Schema.String).annotate({
      description: "Names of containers using the image; may be empty.",
    }),
  }),
]).annotate({ description: "What removing a provider artifact did; removal never forces." });
export type ArtifactRemoval = typeof ArtifactRemoval.Type;

const ArtifactBuildSpecCommon = Schema.Struct({
  kind: Schema.Literal("build"),
  /** Build context root (absolute, host path). */
  context: AbsolutePath,
  /** Build args (string-keyed; values may be expression-resolved upstream). */
  args: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** Target stage (multi-stage builds). */
  target: Schema.optionalKey(Schema.String),
  /** Content hash for buildKey computation. */
  contentHash: Schema.optionalKey(Schema.String),
});

const ArtifactBuildSpecSource = Schema.Union([
  Schema.Struct({
    /** Optional dockerfile/spec path relative to `context`. */
    spec: Schema.optionalKey(PortablePath),
    specInline: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    spec: Schema.optionalKey(Schema.Never),
    /** Inline build-spec contents used in place of a context-relative spec file. */
    specInline: Schema.String.annotate({
      description: "Inline Dockerfile contents built in place of a context-relative Dockerfile.",
    }),
  }),
]);

/**
 * Build spec — describes an artifact build from
 * source.
 */
export const ArtifactBuildSpec = Schema.Union([
  ArtifactBuildSpecCommon.pipe(Schema.fieldsAssign(ArtifactBuildSpecSource.members[0].fields)),
  ArtifactBuildSpecCommon.pipe(Schema.fieldsAssign(ArtifactBuildSpecSource.members[1].fields)),
]);
export type ArtifactBuildSpec = typeof ArtifactBuildSpec.Type;

/**
 * One `build.artifact:` / `build.app:` entry. A bare string runs as the
 * service's planned user; the object form names the user for that step alone.
 */
export const BuildScriptStep = Schema.Union([
  Schema.String,
  Schema.Struct({
    run: Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
      description: "Shell command run for this build step.",
    }),
    user: Schema.optionalKey(ContainerUser).annotate({
      description: "Container identity this step runs as. Defaults to the service's planned user.",
    }),
  }),
]);
export type BuildScriptStep = typeof BuildScriptStep.Type;

/** Build script for `build.app:` entries. */
export const BuildScript = Schema.Union([
  BuildScriptStep,
  layerMerge(Schema.Array(BuildScriptStep), { kind: "replace" }),
]).annotate({
  description: "One build step as a shell string or { run, user } object, or a list of those steps.",
});
export type BuildScript = typeof BuildScript.Type;

const BUILD_GIT_SOURCE_PATH_DESCRIPTION =
  "Absolute image directory that receives the repository's files, without its .git directory, before the step runs.";

// The URL schemes host Git is allowed to fetch for a build source; anything else never reaches Git.
const FETCHABLE_GIT_SCHEMES = new Set(["http", "https", "ssh", "git", "file", "git+ssh", "ssh+git"]);

// A hostname or IPv4 address, or a bracketed IPv6 literal.
const SCP_HOST = String.raw`(?:\[[\da-f:.]+(?:%[\w.-]+)?\]|[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*)`;
const SCP_USER = String.raw`[a-z\d._~-]+`;

// scp-style `[user@]host:path`, by allowlist: an optional plain user name, then a hostname, IPv4
// address, or bracketed IPv6 literal, or the bracketed `[user@host:port]` form.
const SCP_LOCATOR = new RegExp(
  String.raw`^(?:${SCP_USER}@)?(${SCP_HOST}|\[(?:${SCP_USER}@)?${SCP_HOST}:\d+\]):(.*)$`,
  "isu",
);

// A host after an `@` in an scp path: a dotted name, an IPv4 address, `localhost`, or a bracketed
// literal, followed by a path or port, or ending the locator (a trailing `name.git` is a repository).
const PATH_USERINFO_HOST = /@(?:\[[^\]\s]+\]|localhost|[a-z\d-]+(?:\.[a-z\d-]+)+)(?:[/:]|(?<!\.git)$)/iu;

// Control, format (such as a zero-width space), line and paragraph separators, and every space
// separator except the ASCII space a local path may contain. Other non-ASCII text stays allowed.
const HIDDEN_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;

type GitLocatorProblem = "locator" | "https-userinfo" | "password" | "relative-path";

/**
 * Admits only locators the host fetcher accepts, so the locator a plan and its build key keep can
 * never hold a secret: an HTTP(S) URL takes no userinfo (a lone user name can be a token), an SSH,
 * git, or scp-style locator may name a user but no password, and no URL or scp-style locator takes a
 * query or fragment, which Git would only send on as part of the repository path. Host Git runs
 * outside the app root, so a local repository must be named by its absolute path: one leading `/`,
 * a drive path, or a `\\server\share` UNC path.
 */
const decodedUrlPath = (path: string): string | undefined => {
  try {
    return decodeURIComponent(path);
  } catch {
    return undefined;
  }
};

const gitLocatorProblem = (locator: string): GitLocatorProblem | undefined => {
  if (locator !== locator.trim() || HIDDEN_CHARACTER.test(locator)) return "locator";
  const hasPassword = (user: string) => /:|%3a/iu.test(user);
  // A local path holding both `:` and `@` can carry `user:password@host`, even with `/` in the password.
  const pathCredential = (path: string) => path.includes(":") && path.includes("@");
  const scheme = /^([a-z][a-z\d+.-]*):\/\//iu.exec(locator)?.[1]?.toLowerCase();
  if (scheme !== undefined) {
    const url = FETCHABLE_GIT_SCHEMES.has(scheme) ? URL.parse(locator) : null;
    if (url === null || url.search !== "" || url.hash !== "") return "locator";
    if (scheme === "http" || scheme === "https") {
      const authority = locator.slice(scheme.length + 3).split(/[/\\?#]/u, 1)[0] ?? "";
      return url.username !== "" || url.password !== "" || authority.includes("@")
        ? "https-userinfo"
        : undefined;
    }
    if (url.password !== "" || hasPassword(url.username)) return "password";
    if (scheme !== "file") return undefined;
    // A file URL names a local path, so its decoded path gets the local-path check.
    const path = decodedUrlPath(url.pathname);
    if (path === undefined) return "locator";
    return pathCredential(path.replace(/^\/[a-z]:/iu, "")) ? "password" : undefined;
  }
  if (/^[a-z][a-z\d+.-]*::/iu.test(locator)) return "locator";
  if (/^[\\/]{2}/u.test(locator)) {
    // Only `\\server\share` is local; Git fetches `//host/repo` as a protocol-relative URL.
    const server = /^\\\\([^\\/]+)\\[^\\/]/u.exec(locator)?.[1];
    if (server === undefined || /[?#]/u.test(locator)) return "locator";
    if (pathCredential(locator.slice(2))) return "password";
    return /[@:]/u.test(server) ? "locator" : undefined;
  }
  if (locator.startsWith("/") || /^[a-z]:[\\/]/iu.test(locator))
    return pathCredential(locator.replace(/^[a-z]:/iu, "")) ? "password" : undefined;
  // `C:repo` is a path relative to drive C's current directory, not an scp host named C.
  if (/^[a-z]:/iu.test(locator)) return "relative-path";
  const scp = SCP_LOCATOR.exec(locator);
  if (scp === null)
    return locator.includes("@") && locator.includes(":")
      ? "password"
      : locator.includes(":")
        ? "locator"
        : "relative-path";
  const host = scp[1] ?? "";
  // `https:host/repo` is a mistyped URL, not an SSH host named `https`.
  if (FETCHABLE_GIT_SCHEMES.has(host.toLowerCase())) return "locator";
  const path = scp[2] ?? "";
  if (/[?#]/u.test(path)) return "locator";
  if (!path.includes("@")) return path.includes(":") ? "locator" : undefined;
  // `user:password@host/path` parses as host `user` with the password, which may hold `/`, `@`, or
  // `:`, and the real host in the path. A repository path may hold `@` only past its first segment,
  // never before a host, and only on a dotted or bracketed host, which a user name rarely is.
  return path.includes(":") ||
    (path.split("/", 1)[0] ?? "").includes("@") ||
    PATH_USERINFO_HOST.test(path) ||
    !/[.[]/u.test(host)
    ? "password"
    : undefined;
};

const GIT_LOCATOR_DESCRIPTION =
  "Repository to fetch on the host with your own git and SSH setup: an HTTPS, SSH, or scp-style URL without a password, or the absolute path of a local repository.";

const locatorCheck = (problem: GitLocatorProblem, message: string, reason: string) =>
  Schema.makeFilter((locator: string) => gitLocatorProblem(locator) !== problem, {
    message,
    "lando/issue-reason": reason,
  });

const GitLocator = Schema.String.annotate({ description: GIT_LOCATOR_DESCRIPTION }).pipe(
  Schema.check(
    Schema.isMinLength(1),
    locatorCheck(
      "locator",
      "Git source locators must be an http, https, ssh, git, or file URL with no query or fragment, an scp-style host:path, or an absolute path, with no surrounding spaces or hidden characters.",
      "build.git-locator",
    ),
    locatorCheck(
      "https-userinfo",
      "An HTTPS git source cannot include a user name, password, or token; Lando never stores credentials in a plan.",
      "build.git-credentials",
    ),
    locatorCheck(
      "password",
      "An SSH git source can name a user but not a password; Lando never stores credentials in a plan.",
      "build.git-credentials",
    ),
    locatorCheck(
      "relative-path",
      "Git source paths must be absolute; host Git does not run in the app folder.",
      "build.git-relative-path",
    ),
  ),
);

/** A git repository fetched on the host and copied into the image before its step runs. */
export const BuildGitSource = Schema.Struct({
  git: GitLocator.annotate({ description: GIT_LOCATOR_DESCRIPTION }),
  ref: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMinLength(1)))).annotate({
    description:
      "Tag, branch, or full 40-character commit SHA; defaults to the repository's default branch. A tag or branch is resolved again only when Lando builds the image, as lando rebuild does.",
  }),
  path: Schema.String.annotate({ description: BUILD_GIT_SOURCE_PATH_DESCRIPTION })
    .pipe(
      Schema.check(
        Schema.isMaxLength(256),
        Schema.isPattern(/^\/(?:[A-Za-z0-9_-][A-Za-z0-9._+-]*)(?:\/[A-Za-z0-9_-][A-Za-z0-9._+-]*)*$/u),
      ),
    )
    .annotate({ description: BUILD_GIT_SOURCE_PATH_DESCRIPTION }),
}).annotate({ description: "A git repository Lando fetches on the host for one build.artifact step." });
export type BuildGitSource = typeof BuildGitSource.Type;

/**
 * One `build.artifact:` entry. The object form may also name git repositories
 * Lando fetches on the host and copies into the image before the step runs.
 */
export const ArtifactBuildScriptStep = Schema.Union([
  Schema.String,
  Schema.Struct({
    run: Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
      description: "Shell command run for this build step.",
    }),
    user: Schema.optionalKey(ContainerUser).annotate({
      description: "Container identity this step runs as. Defaults to the service's planned user.",
    }),
    sources: Schema.optionalKey(
      layerMerge(Schema.NonEmptyArray(BuildGitSource), { kind: "replace" }),
    ).annotate({
      description:
        "Git repositories Lando fetches on the host and copies into the image before this step runs; no credential enters the image.",
    }),
  }),
]);
export type ArtifactBuildScriptStep = typeof ArtifactBuildScriptStep.Type;

/** Build script for `build.artifact:` entries. */
export const ArtifactBuildScript = Schema.Union([
  ArtifactBuildScriptStep,
  layerMerge(Schema.Array(ArtifactBuildScriptStep), { kind: "replace" }),
]).annotate({
  description:
    "One image build step as a shell string or { run, user, sources } object, or a list of those steps.",
});
export type ArtifactBuildScript = typeof ArtifactBuildScript.Type;
