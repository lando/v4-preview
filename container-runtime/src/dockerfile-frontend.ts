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

/** The repository of a reference to Docker's own Dockerfile frontend, in any registry; else undefined. */
export const dockerFrontendRepository = (frontend: string): string | undefined =>
  /^((?:.*\/)?docker\/dockerfile)(?:[:@].*)?$/u.exec(frontend)?.[1];
