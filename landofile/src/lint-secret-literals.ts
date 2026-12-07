import { relative, sep } from "node:path";
import {
  eligibleBindingPath,
  isLandofileOverride,
  isLandofileReset,
  isPlainRecord,
} from "@lando/sdk/landofile";
import { type ConfigLintViolation, LANDO_DOCS_URL, type ValidationIssuePath } from "@lando/sdk/schema";
import {
  isPublicDefaultCredential,
  isSecretStructuralName,
  nameSegments,
  parseSecretReference,
} from "@lando/sdk/secrets";
import { Result } from "effect";
import { authoredPublicCredentialValues } from "./authored-literal.ts";
import { attributeLintIssue } from "./lint-source.ts";
import type { GitFileState } from "./ports.ts";
import type { SourceDocument } from "./provenance.ts";
import { detectTemplateDirective } from "./template-render.ts";

const GUIDE = `${LANDO_DOCS_URL}guides/config/secret-stores/#keep-credentials-out-of-git`;
const ROTATE =
  " If you committed a real credential, rotate it: removing it from the file does not remove it from git history.";
const COMMITTED_LAYERS: ReadonlySet<string> = new Set(["base", "dist", "upstream", "canonical"]);
// A container reads these on its first start to create its own account, so the value unlocks
// only that local container.
const BOOTSTRAP_SEGMENTS: ReadonlySet<string> = new Set(["bootstrap", "init", "initdb"]);

type Literal = {
  readonly path: ValidationIssuePath;
  readonly name: string;
  readonly kind: "secret-named" | "url-credential";
};

/** A Landofile YAML file and the credentials written in it as literals. */
export interface SecretLiteralFile {
  readonly source: SourceDocument;
  /** A file the app shares through git by convention; the `local` and `user` layers are not. */
  readonly committed: boolean;
  readonly literals: readonly Literal[];
}

const unwrap = (value: unknown): unknown => {
  if (isLandofileReset(value)) return undefined;
  return isLandofileOverride(value) ? unwrap(value.value) : value;
};

/** Map entries and `NAME=value` list entries at a `${secret:...}` binding site, as authored. */
function* bindingSiteLiterals(
  node: unknown,
  path: ValidationIssuePath = [],
): Generator<{ readonly path: ValidationIssuePath; readonly name: string; readonly value: string }> {
  const value = unwrap(node);
  const entries: [string | number, unknown][] = Array.isArray(value)
    ? [...value.entries()]
    : isPlainRecord(value)
      ? Object.entries(value)
      : [];
  for (const [key, child] of entries) {
    const childPath = [...path, key];
    const leaf = unwrap(child);
    if (!eligibleBindingPath(childPath)) yield* bindingSiteLiterals(child, childPath);
    else if (typeof key === "string" && (typeof leaf === "string" || typeof leaf === "number"))
      yield { path: childPath, name: key, value: String(leaf) };
    else if (typeof key === "number" && typeof leaf === "string") {
      const equals = leaf.indexOf("=");
      if (equals > 0) yield { path: childPath, name: leaf.slice(0, equals), value: leaf.slice(equals + 1) };
    }
  }
}

/** Service names and network aliases of the app, plus local-only addresses. */
const localHosts = (composed: unknown): ReadonlySet<string> => {
  const hosts = new Set(["localhost", "0.0.0.0", "[::1]"]);
  const services = isPlainRecord(composed) ? unwrap(composed.services) : undefined;
  for (const [name, service] of Object.entries(isPlainRecord(services) ? services : {})) {
    hosts.add(name.toLowerCase());
    const config = unwrap(service);
    const aliases = isPlainRecord(config) ? unwrap(config.hostnames) : undefined;
    for (const alias of Array.isArray(aliases) ? aliases : [])
      if (typeof alias === "string") hosts.add(alias.toLowerCase());
  }
  return hosts;
};

const isLocalHost = (host: string, hosts: ReadonlySet<string>): boolean =>
  hosts.has(host) ||
  host.startsWith("127.") ||
  [".localhost", ".internal", ".lndo.site"].some((suffix) => host.endsWith(suffix));

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    // A malformed escape is still a password; compare it as written.
    return text;
  }
};

/**
 * The host and password of a `scheme://user:password@host` value, if it has a password. A
 * hand-written password often holds a raw `#`, `/`, or `?` that ends the URL authority early and
 * fails URL parsing, so such a value is split at its last `@` instead.
 */
const urlCredential = (value: string): { readonly host: string; readonly password: string } | undefined => {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//iu.exec(value);
  if (scheme === null) return undefined;
  const url = URL.parse(value);
  if (url !== null)
    return url.password === ""
      ? undefined
      : { host: url.hostname.toLowerCase(), password: decoded(url.password) };
  const rest = value.slice(scheme[0].length);
  const at = rest.lastIndexOf("@");
  const colon = rest.indexOf(":");
  if (at < 0 || colon < 0 || colon > at || colon === at - 1) return undefined;
  const host = /^\[[^\]]*\]|^[^/?#:]*/u.exec(rest.slice(at + 1))?.[0] ?? "";
  return { host: host.toLowerCase(), password: decoded(rest.slice(colon + 1, at)) };
};

type Context = {
  readonly publicValues: ReadonlySet<string>;
  readonly hosts: ReadonlySet<string>;
  /** False when a failed load may have dropped a service, so a host missing from `hosts` proves nothing. */
  readonly hostsComplete: boolean;
};

/** A URL credential is judged by its host alone; the name-based exclusions never exempt one. */
const literalKind = (
  path: ValidationIssuePath,
  name: string,
  value: string,
  { publicValues, hosts, hostsComplete }: Context,
): Literal["kind"] | undefined => {
  if (path[0] === "services" && path[2] === "creds") return undefined;
  if (value.trim().length === 0 || value.includes("{{") || value.includes("${")) return undefined;
  const url = urlCredential(value);
  if (url !== undefined)
    return !hostsComplete || isLocalHost(url.host, hosts) || isPublicDefaultCredential(url.password)
      ? undefined
      : "url-credential";
  if (!isSecretStructuralName(name)) return undefined;
  const segments = nameSegments(name);
  if (segments.some((segment) => segment === "public" || segment === "publishable")) return undefined;
  if (
    path[0] === "services" &&
    path[2] === "environment" &&
    segments.some((segment) => BOOTSTRAP_SEGMENTS.has(segment))
  )
    return undefined;
  return isPublicDefaultCredential(value) || publicValues.has(value) ? undefined : "secret-named";
};

/**
 * Credentials written as literals in the app's Landofile YAML, read file by file as authored, so a
 * value another layer overrides is still found. Docker Compose files are skipped, since
 * `${secret:...}` would break them for `docker compose`, and so are user-profile and remote
 * includes, which live outside the app's repository.
 */
export const secretLiteralFiles = (
  documents: readonly SourceDocument[],
  composed: unknown,
  hostsComplete: boolean,
): readonly SecretLiteralFile[] => {
  const scanned = documents.filter(
    (source) =>
      source.form === "yaml" &&
      (source.include === undefined ||
        (source.include.location === "app" && source.include.kind !== "compose")) &&
      detectTemplateDirective(source.content) === undefined,
  );
  const publicValues = new Set(authoredPublicCredentialValues(composed));
  for (const source of scanned) {
    for (const value of authoredPublicCredentialValues(source.document)) publicValues.add(value);
  }
  const context: Context = { publicValues, hosts: localHosts(composed), hostsComplete };
  return scanned.flatMap((source) => {
    const literals = [...bindingSiteLiterals(source.document)].flatMap(({ path, name, value }) => {
      const kind = literalKind(path, name, value, context);
      return kind === undefined ? [] : [{ path, name, kind }];
    });
    return literals.length === 0 ? [] : [{ source, committed: COMMITTED_LAYERS.has(source.layer), literals }];
  });
};

const committedSuggestion = ({ path, name, kind }: Literal): string => {
  const reference =
    kind === "url-credential"
      ? "Replace the password in the URL with a ${secret:...} reference"
      : Result.isSuccess(parseSecretReference(name))
        ? `Set ${name} to \${secret:${name}}`
        : "Replace the value with a ${secret:...} reference";
  const elsewhere = path[0] === "services" ? ".lando.local.yml or an env file" : ".lando.local.yml";
  return `${reference}, or move the value to ${elsewhere}.${ROTATE} See ${GUIDE}.`;
};

const committedFindings = (file: SecretLiteralFile, state: GitFileState | undefined) =>
  state === "ignored"
    ? []
    : file.literals.map((literal) =>
        attributeLintIssue(
          {
            rule: "env.committed-secret-literal",
            reason: "committed-file",
            severity: "warning",
            path: literal.path,
            message:
              literal.kind === "url-credential"
                ? `${literal.name} holds a URL with a password, written as a literal in a committed Landofile.`
                : `${literal.name} is a secret-named value written as a literal in a committed Landofile.`,
            suggestion: committedSuggestion(literal),
            source: { file: file.source.file, layer: file.source.layer, path: literal.path },
          },
          "fragment",
          [file.source],
        ),
      );

const nameList = new Intl.ListFormat("en", { type: "conjunction" });

/** Quote a path for a shell when it holds anything but plain path characters. */
const shellPath = (path: string): string =>
  /^[\w./-]+$/u.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;

/** One finding per local file git would keep, since one `.gitignore` line fixes all of its values. */
const localFileFinding = (file: SecretLiteralFile, state: GitFileState | undefined, appRoot: string) => {
  const [first] = file.literals;
  if (first === undefined || (state !== "tracked" && state !== "untracked")) return [];
  const name = relative(appRoot, file.source.file).split(sep).join("/");
  const held = [...new Set(file.literals.map((literal) => literal.name))];
  return [
    attributeLintIssue(
      {
        rule: "env.committed-secret-literal",
        reason: state === "tracked" ? "local-file-tracked" : "local-file-not-ignored",
        severity: "warning",
        path: first.path,
        message: `${name} holds ${nameList.format(held)} as ${held.length === 1 ? "a literal" : "literals"}, and git ${state === "tracked" ? "tracks the file" : "does not ignore the file"}.`,
        suggestion:
          state === "tracked"
            ? `Run git rm --cached ${shellPath(name)}, then add ${name} to .gitignore.${ROTATE} See ${GUIDE}.`
            : `Add ${name} to .gitignore so git never commits it.${ROTATE} See ${GUIDE}.`,
        source: { file: file.source.file, layer: file.source.layer, path: first.path },
      },
      "fragment",
      [file.source],
    ),
  ];
};

/**
 * Warnings for credentials git keeps or would keep. Without git's answer for a file, the layer
 * decides: committed layers warn, and the `local` and `user` layers stay quiet.
 */
export const secretLiteralWarnings = (
  files: readonly SecretLiteralFile[],
  states: ReadonlyMap<string, GitFileState>,
  appRoot: string,
): readonly ConfigLintViolation[] =>
  files.flatMap((file) => {
    const state = states.get(file.source.file);
    return file.committed ? committedFindings(file, state) : localFileFinding(file, state, appRoot);
  });
