import { Effect, Stream } from "effect";
import type { EngineHttpApi, EngineHttpRequest } from "../../src/engine-api.ts";
import { tarFiles } from "./secret-file-archives.ts";

/** Whether every `test "$(cat <file>)" = <value>` step finds that value in a secret mounted at the file. */
const stepsPass = (query: URLSearchParams, files: ReadonlyMap<string, string>) => {
  const sources = new Map(
    (JSON.parse(query.get("secrets") ?? "[]") as string[]).map((entry) => {
      const fields = new URLSearchParams(entry.replaceAll(",", "&"));
      return [fields.get("id"), files.get(`/${fields.get("src")}`)] as const;
    }),
  );
  const dockerfile = files.get(`/${query.get("dockerfile") ?? "Dockerfile"}`) ?? "";
  return dockerfile.split("\n").every((line) => {
    const read = /^RUN (.*)test "\$\(cat (\S+)\)" = (\S+)$/u.exec(line);
    if (read === null) return true;
    const [, mounts = "", file, value] = read;
    return mounts.split(" ").some((mount) => {
      const options = new URLSearchParams(mount.replace(/^--mount=/u, "").replaceAll(",", "&"));
      const id = options.get("id");
      return (
        options.get("type") === "secret" &&
        (options.get("target") ?? `/run/secrets/${id}`) === file &&
        sources.get(id) === value
      );
    });
  });
};

/** Gives a hand-written fake engine image builds whose secret-reading steps pass or fail by the real value. */
export const installBuildSecretSteps = (api: EngineHttpApi): void => {
  const { request, stream } = api;
  if (request === undefined || stream === undefined)
    throw new TypeError("Build secret steps require request and stream.");
  const tags = new Set<string>();
  const build = (input: EngineHttpRequest) => {
    const url = new URL(input.path, "http://fake-engine");
    if (input.method !== "POST" || url.pathname !== "/build") return undefined;
    // A streamed build sends its context as an upload.
    const context = input.stdin ?? input.upload;
    if (context === undefined) return undefined;
    return Effect.promise(async () => {
      const files = new Map(
        tarFiles(await new Response(context).bytes()).map(({ path, text }) => [path, text] as const),
      );
      if (!stepsPass(url.searchParams, files)) return JSON.stringify({ error: "step failed" });
      tags.add(url.searchParams.get("t") ?? "built");
      return JSON.stringify({ aux: { ID: "sha256:built" } });
    });
  };
  const inspected = (path: string) => /^\/images\/([^/]+)\/json$/u.exec(path)?.[1];
  Object.assign(api, {
    request: (input: EngineHttpRequest) =>
      build(input)?.pipe(Effect.map((body) => ({ status: 200, body }))) ??
      (tags.has(decodeURIComponent(inspected(input.path) ?? ""))
        ? Effect.succeed({ status: 200, body: JSON.stringify({ Id: "sha256:built", Config: {} }) })
        : request(input)),
    stream: (input: EngineHttpRequest) => {
      const output = build(input);
      return output === undefined
        ? stream(input)
        : Stream.fromEffect(output).pipe(Stream.map((body) => new TextEncoder().encode(body)));
    },
  });
};
