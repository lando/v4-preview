export interface GitHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly protocol: string;
  readonly fetch: boolean;
  /** Object ids named by `want` lines in a fetch request body. */
  readonly wants: readonly string[];
}

export interface GitHttpServer {
  readonly url: (repoName: string) => string;
  readonly requests: readonly GitHttpRequest[];
  /** Answer every later request with this HTTP status until called with `undefined`. */
  readonly failWith: (status: number | undefined) => void;
  readonly stop: () => Promise<void>;
}

/** Serve caller-owned bare repositories; stop before removing the project root. */
export const startGitHttpServer = (
  root: string,
  aliases?: Readonly<Record<string, string>>,
): GitHttpServer => {
  const requests: GitHttpRequest[] = [];
  const backends = new Set<Bun.Subprocess>();
  let failure: number | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (failure !== undefined) return new Response("Unavailable", { status: failure });
      const url = new URL(request.url);
      const protocol = request.headers.get("git-protocol") ?? "";
      const body = request.method === "POST" ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
      const upload = new TextDecoder().decode(body);
      requests.push({
        method: request.method,
        path: url.pathname,
        protocol,
        fetch: upload.includes("command=fetch") || upload.includes("want "),
        wants: [...upload.matchAll(/want ([0-9a-f]{40,64})\b/gu)].map((match) => match[1] ?? ""),
      });
      const segments = url.pathname.split("/");
      const repo = segments[1];
      const canonical = repo === undefined ? undefined : aliases?.[repo];
      if (canonical !== undefined) {
        segments[1] = canonical;
        url.pathname = segments.join("/");
        return Response.redirect(url.href, 302);
      }
      const proc = Bun.spawn(["git", "http-backend"], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: decodeURIComponent(url.pathname),
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
          REMOTE_ADDR: "127.0.0.1",
          GIT_PROTOCOL: protocol,
          HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
        },
        stdin: body,
        stdout: "pipe",
        stderr: "pipe",
      });
      backends.add(proc);
      void proc.exited.then(() => backends.delete(proc));
      const [output, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).arrayBuffer(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode !== 0) return new Response(stderr, { status: 500 });
      const bytes = Buffer.from(output);
      const boundary = bytes.indexOf("\r\n\r\n");
      if (boundary < 0) return new Response("Missing git CGI headers", { status: 502 });
      const headers = new Headers();
      let status = 200;
      for (const line of bytes.subarray(0, boundary).toString("utf8").split("\r\n")) {
        const separator = line.indexOf(":");
        const name = line.slice(0, separator);
        const value = line.slice(separator + 1).trim();
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else headers.append(name, value);
      }
      return new Response(bytes.subarray(boundary + 4), { status, headers });
    },
  });
  const origin = server.url.origin;
  return {
    url: (repoName) => `${origin}/${encodeURIComponent(repoName)}`,
    requests,
    failWith: (status) => {
      failure = status;
    },
    // Reap in-flight backends so callers can remove the repositories they still hold open.
    stop: async () => {
      await server.stop(true);
      for (const backend of backends) backend.kill();
      await Promise.allSettled([...backends].map((backend) => backend.exited));
    },
  };
};
