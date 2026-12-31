import { Option, Schema } from "effect";

const JsonFrontend = Schema.fromJsonString(Schema.Struct({ syntax: Schema.String }));

/** The Dockerfile text BuildKit reads directives from: without a byte order mark or a shebang line. */
export const dockerfileBody = (text: string): string =>
  text.replace(/^\uFEFF/u, "").replace(/^#![^\n]*(?:\n|$)/u, "");

/** The syntax frontend BuildKit would run: a `#` directive, else a `//` one, else a JSON `syntax` key. */
export const syntaxFrontend = (text: string): string | undefined => {
  const source = dockerfileBody(text);
  return (
    /^(?:#[ \t]*(?:escape|check)[ \t]*=[^\n]*\n)*#[ \t]*syntax[ \t]*=[ \t]*(\S+)/iu.exec(source)?.[1] ??
    /^(?:\/\/[ \t]*(?:escape|check)[ \t]*=[^\n]*\n)*\/\/[ \t]*syntax[ \t]*=[ \t]*(\S+)/iu.exec(source)?.[1] ??
    Option.getOrUndefined(Schema.decodeUnknownOption(JsonFrontend)(source))?.syntax
  );
};

const DOCKER_FRONTEND = /^((?:.*\/)?docker\/dockerfile)(?::([^@]*))?(?:@.*)?$/u;

/** Whether a frontend reference names Docker's own Dockerfile frontend, in any registry. */
export const isDockerFrontend = (frontend: string): boolean => DOCKER_FRONTEND.test(frontend);

/** Another release of Docker's own frontend, from the same repository and channel; else undefined. */
export const dockerFrontendRelease = (frontend: string, release: string): string | undefined => {
  const [, repository, tag] = DOCKER_FRONTEND.exec(frontend) ?? [];
  if (repository === undefined) return undefined;
  return `${repository}:${release}${/(?:^|-)labs$/u.test(tag ?? "") ? "-labs" : ""}`;
};

/** The Dockerfile a build uses when the project names none. Docker finds a lowercase one, and Podman doesn't. */
export const defaultDockerfile = (inContext: (name: string) => boolean): string =>
  !inContext("Dockerfile") && inContext("dockerfile") ? "dockerfile" : "Dockerfile";
