import { expect, test } from "bun:test";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GitHttpClient, makeGitTransport } from "@lando/git/transport";
import { Effect } from "effect";
import { makeTestProcessRunner, withTestSources } from "../src/testing.ts";

const fixtureGit = async (cwd: string, ...args: string[]) => {
  const p = Bun.spawn(["git", "-c", "core.hooksPath=", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.test",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.test",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, out, err] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  if (status !== 0) throw new Error(err);
  return out.trim();
};

const http: GitHttpClient = async (signal, run) =>
  run(async (input) => {
    const response = await fetch(input.url, {
      method: input.method,
      headers: input.headers,
      ...(input.body === undefined ? {} : { body: input.body.slice() }),
      ...(signal === undefined ? {} : { signal }),
    });
    return {
      url: response.url,
      statusCode: response.status,
      statusMessage: response.statusText,
      headers: Object.fromEntries(response.headers),
      body: (async function* () {
        if (response.body === null) return;
        for await (const chunk of response.body) yield chunk;
      })(),
    };
  });

test.skipIf(Bun.which("git") === null)(
  "bundled HTTP acquires HEAD, tag, and a non-tip pinned SHA without host git",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-bundled-git-"));
    const processes = new Set<Bun.Subprocess>();
    const aliasRequests: string[] = [];
    const uploadAuthorizations: (string | null)[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname.startsWith("/alias.git/")) {
          aliasRequests.push(request.method);
          const target = new URL(url);
          target.pathname = url.pathname.replace("/alias.git/", "/remote.git/");
          return Response.redirect(target.href, 302);
        }
        if (request.method === "POST") uploadAuthorizations.push(request.headers.get("authorization"));
        const body =
          request.method === "POST" ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
        const p = Bun.spawn(["git", "http-backend"], {
          env: {
            ...process.env,
            GIT_PROJECT_ROOT: root,
            GIT_HTTP_EXPORT_ALL: "1",
            PATH_INFO: url.pathname,
            QUERY_STRING: url.search.slice(1),
            REQUEST_METHOD: request.method,
            CONTENT_TYPE: request.headers.get("content-type") ?? "",
            REMOTE_ADDR: "127.0.0.1",
          },
          stdin: body,
          stdout: "pipe",
          stderr: "pipe",
        });
        processes.add(p);
        const [output, err, status] = await Promise.all([
          new Response(p.stdout).arrayBuffer(),
          new Response(p.stderr).text(),
          p.exited,
        ]);
        processes.delete(p);
        if (status !== 0) return new Response(err, { status: 500 });
        const bytes = Buffer.from(output);
        const at = bytes.indexOf("\r\n\r\n");
        const headers = new Headers();
        if (at < 0) return new Response("missing CGI headers", { status: 500 });
        let statusCode = 200;
        for (const line of bytes.subarray(0, at).toString().split("\r\n")) {
          const colon = line.indexOf(":");
          const name = line.slice(0, colon);
          const value = line.slice(colon + 1).trim();
          if (name.toLowerCase() === "status") statusCode = Number.parseInt(value, 10);
          else headers.append(name, value);
        }
        return new Response(bytes.subarray(at + 4), { status: statusCode, headers });
      },
    });
    try {
      const work = join(root, "work");
      await mkdir(work);
      const bare = join(root, "remote.git");
      await fixtureGit(root, "init", "-q", "--bare", "--initial-branch=main", bare);
      await fixtureGit(work, "init", "-q", "--initial-branch=main");
      await writeFile(join(work, ".gitattributes"), "* text eol=crlf\n");
      await writeFile(join(work, "file.txt"), "first\n$Id$\n");
      await writeFile(join(work, "run.sh"), "#!/bin/sh\nexit 0\n");
      await chmod(join(work, "run.sh"), 0o755);
      if (process.platform !== "win32") await symlink("file.txt", join(work, "link"));
      await fixtureGit(work, "add", ".");
      await fixtureGit(work, "commit", "-qm", "first");
      const first = await fixtureGit(work, "rev-parse", "HEAD");
      await fixtureGit(work, "tag", "-a", "v1", "-m", "annotated");
      await fixtureGit(work, "tag", "-a", "collision", "-m", "annotated");
      await writeFile(join(work, "file.txt"), "middle\n");
      await fixtureGit(work, "add", ".");
      await fixtureGit(work, "update-index", "--add", "--cacheinfo", `160000,${first},nested`);
      await fixtureGit(work, "commit", "-qm", "middle");
      const middle = await fixtureGit(work, "rev-parse", "HEAD");
      await fixtureGit(work, "branch", "collision");
      await writeFile(join(work, "file.txt"), "tip\n");
      await fixtureGit(work, "add", "file.txt");
      await fixtureGit(work, "commit", "-qm", "tip");
      const tip = await fixtureGit(work, "rev-parse", "HEAD");
      expect(await fixtureGit(work, "ls-tree", "HEAD", "nested")).toContain("commit");
      await fixtureGit(work, "push", "-q", "--mirror", bare);
      const runner = { ...makeTestProcessRunner(), run: () => Effect.die("host git must not run") };
      const transport = makeGitTransport(runner, { systemCaPems: () => [], http });
      const url = new URL("/remote.git", server.url).href;
      // A challenge at upload-pack happens after init; fallback may remove only its own metadata.
      const challenge: GitHttpClient = (signal, run) =>
        http(signal, (realRequest) =>
          run(async (request) =>
            request.method === "POST"
              ? {
                  url: request.url,
                  statusCode: 401,
                  statusMessage: "",
                  headers: {},
                  body: (async function* () {})(),
                }
              : realRequest(request),
          ),
        );
      const authorizedUrl = url.replace("http:", "https:");
      const authorizedChallenge: GitHttpClient = (signal, run) =>
        challenge(signal, (request) =>
          run(async (input) => {
            const response = await request({ ...input, url: input.url.replace("https:", "http:") });
            return { ...response, url: response.url.replace("http:", "https:") };
          }),
        );
      let hostCalls = 0;
      const fallbackRunner = {
        ...makeTestProcessRunner(),
        run: (input: Parameters<ReturnType<typeof makeTestProcessRunner>["run"]>[0]) => {
          hostCalls += 1;
          return Effect.succeed({
            exitCode: 0,
            stdout: input.args.includes("--get-url")
              ? authorizedUrl
              : input.args.includes("--get-urlmatch")
                ? "false"
                : middle,
            stderr: "",
          });
        },
      };
      const fallback = makeGitTransport(fallbackRunner, {
        systemCaPems: () => [],
        http: authorizedChallenge,
      });
      const fallbackDest = join(root, "auth-fallback");
      await mkdir(fallbackDest);
      await writeFile(join(fallbackDest, "unrelated.txt"), "preserve");
      expect(
        await fallback.fetch({
          url: authorizedUrl,
          ref: middle,
          dest: fallbackDest,
        }),
      ).toEqual({ commit: middle });
      expect(await readFile(join(fallbackDest, "unrelated.txt"), "utf8")).toBe("preserve");
      expect(hostCalls).toBeGreaterThan(0);
      await expect(access(join(fallbackDest, ".git"))).rejects.toThrow();

      expect(await transport.resolve?.({ url, ref: "v1" })).toBe(first);
      expect(await transport.resolve?.({ url, ref: "collision" })).toBeUndefined();
      const collision = join(root, "out-collision");
      expect(await transport.fetch({ url, ref: "collision", dest: collision })).toEqual({ commit: first });
      for (const [ref, expected, content] of [
        ["v1", first, "first\n$Id$\n"],
        [middle, middle, "middle\n"],
        ["HEAD", tip, "tip\n"],
      ] as const) {
        const dest = join(root, `out-${ref}`);
        expect(await transport.fetch({ url, ref, dest })).toEqual({ commit: expected });
        expect(await readFile(join(dest, "file.txt"), "utf8")).toBe(content);
        if (process.platform !== "win32")
          expect((await stat(join(dest, "run.sh"))).mode & 0o111).toBeTruthy();
        if (process.platform !== "win32") expect(await readlink(join(dest, "link"))).toBe("file.txt");
        if (ref !== "v1") expect((await stat(join(dest, "nested"))).isDirectory()).toBe(true);
        await expect(access(join(dest, ".git"))).rejects.toThrow();
      }
      const redirected = join(root, "redirected");
      const alias = new URL("alias.git", server.url).href;
      expect(await transport.fetch({ url: alias, dest: redirected })).toEqual({ commit: tip });
      expect(aliasRequests).toEqual(["GET"]);
      const movedRequests: string[] = [];
      const moved = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          movedRequests.push(request.method);
          const target = new URL(request.url.replace("/moved.git/", "/remote.git/"));
          target.port = String(server.port);
          return Response.redirect(target.href, 301);
        },
      });
      try {
        const relocated = join(root, "relocated");
        const movedUrl = new URL("/moved.git", moved.url);
        movedUrl.username = "reader";
        movedUrl.password = "moved-origin-secret";
        expect(await transport.fetch({ url: movedUrl.href, ref: middle, dest: relocated })).toEqual({
          commit: middle,
        });
        expect(await readFile(join(relocated, "file.txt"), "utf8")).toBe("middle\n");
        expect(movedRequests).toEqual(["GET"]);
        expect(uploadAuthorizations.at(-1)).toBeNull();
      } finally {
        await moved.stop(true);
      }
      let uploadStatus: number | undefined;
      const failureFixture: GitHttpClient = (signal, run) =>
        http(signal, (realRequest) =>
          run((request) => {
            if (request.method !== "POST" || uploadStatus === undefined) return realRequest(request);
            return Promise.resolve({
              url: request.url,
              statusCode: uploadStatus,
              statusMessage: "",
              headers: { "content-type": "application/x-git-upload-pack-result" },
              body: (async function* () {
                yield new TextEncoder().encode("0008NAK\n0009not-a0000");
              })(),
            });
          }),
        );
      const failureTransport = makeGitTransport(runner, { systemCaPems: () => [], http: failureFixture });
      // Force a real fetch rather than a cache hit on unchanged advertised HEAD.
      await withTestSources({ git: { fetch: failureTransport.fetch } }, ({ session }) =>
        Effect.gen(function* () {
          const locator = { url, ref: "main" };
          yield* session.acquireGit(locator);
          const reopened: string[] = [];
          const options = { onStaleFallback: (commit: string) => void reopened.push(commit) };

          uploadStatus = 200;
          const corrupt = yield* Effect.result(session.acquireGit(locator, options));
          expect(corrupt).toMatchObject({ _tag: "Failure", failure: { kind: "fetch-failed" } });

          uploadStatus = 404;
          const missing = yield* Effect.result(session.acquireGit(locator, options));
          expect(missing).toMatchObject({ _tag: "Failure", failure: { kind: "not-found" } });
          expect(reopened).toEqual([]);

          uploadStatus = 503;
          const stale = yield* session.acquireGit(locator, options);
          expect(stale.pin.commit).toBe(tip);
          expect(reopened).toEqual([tip]);
        }),
      );
    } finally {
      await server.stop(true);
      for (const p of processes) p.kill();
      await rm(root, { recursive: true, force: true });
    }
  },
);

const fakeStatus =
  (status: number): GitHttpClient =>
  async (_signal, run) =>
    run(async ({ url }) => ({
      url,
      statusCode: status,
      statusMessage: "",
      headers: {},
      body: (async function* () {})(),
    }));

test("a project can refuse host credentials before Git resolves or fetches a source", async () => {
  const refusal = new Error("project host access refused");
  const ssh = "git@example.test:team/r.git";
  const https = "https://example.test/team/r.git";
  const requested: string[] = [];
  const runner = { ...makeTestProcessRunner(), run: () => Effect.die("host Git must remain idle") };
  const transport = makeGitTransport(runner, {
    systemCaPems: () => [],
    http: fakeStatus(401),
    authorizeHostAccess: async ({ url, authentication }) => {
      requested.push(`${authentication} ${url}`);
      throw refusal;
    },
  });
  const dest = join(tmpdir(), "unused-refused-project-checkout");
  await expect(transport.resolve?.({ url: ssh })).rejects.toBe(refusal);
  await expect(transport.fetch({ url: ssh, dest })).rejects.toBe(refusal);
  await expect(transport.resolve?.({ url: https })).rejects.toBe(refusal);
  await expect(transport.fetch({ url: https, dest })).rejects.toBe(refusal);
  expect(requested).toEqual([
    `ssh ${ssh}`,
    `ssh ${ssh}`,
    `https-challenge ${https}`,
    `https-challenge ${https}`,
  ]);
});

test("an HTTPS challenge from the source's origin retries once through host Git with stored credentials", async () => {
  const url = "https://example.test/r.git";
  const calls: (readonly string[])[] = [];
  const commit = "a".repeat(40);
  const runner = {
    ...makeTestProcessRunner(),
    run: (input: Parameters<ReturnType<typeof makeTestProcessRunner>["run"]>[0]) => {
      calls.push(input.args);
      return Effect.succeed({
        exitCode: 0,
        stdout: input.args.includes("--get-url")
          ? url
          : input.args.includes("--get-urlmatch")
            ? "false"
            : `${commit}\tHEAD`,
        stderr: "",
      });
    },
  };
  for (const status of [401, 403]) {
    const transport = makeGitTransport(runner, { systemCaPems: () => [], http: fakeStatus(status) });
    await expect(transport.resolve?.({ url: "http://example.test/r.git" })).rejects.toMatchObject({
      kind: "auth",
    });
    expect(calls).toEqual([]);
    expect(await transport.resolve?.({ url })).toBe(commit);
    expect(calls).toHaveLength(4);
    expect(calls[1]).toContain("--get-url");
    expect(calls[2]).toContain("--get-urlmatch");
    expect(calls[3]).toContain("http.followRedirects=false");
    expect(calls[3]).toContain(`http.${url}.followRedirects=false`);
    expect(calls[3]).toContain("--git-dir");
    calls.length = 0;
  }
  const unavailable = makeGitTransport(runner, { systemCaPems: () => [], http: fakeStatus(500) });
  await expect(unavailable.resolve?.({ url })).rejects.toThrow();
  expect(calls).toEqual([]);
});

test.each([
  "http://example.test/r.git",
  "https://wrong.test/r.git",
  "ssh://wrong.test/r.git",
  "git@wrong.test:team/r.git",
  "file:///srv/r.git",
])("host Git refuses rewritten source %s before its network command", async (rewritten) => {
  let networkCalls = 0;
  const runner = {
    ...makeTestProcessRunner(),
    run: (input: Parameters<ReturnType<typeof makeTestProcessRunner>["run"]>[0]) => {
      if (input.args.includes("ls-remote") && !input.args.includes("--get-url")) networkCalls++;
      return Effect.succeed({ exitCode: 0, stdout: rewritten, stderr: "" });
    },
  };
  const transport = makeGitTransport(runner, { systemCaPems: () => [], http: fakeStatus(401) });
  await expect(transport.resolve?.({ url: "https://example.test/r.git" })).rejects.toMatchObject({
    kind: "auth",
    message: "Host Git rewrites this source to a different origin or protocol.",
  });
  expect(networkCalls).toBe(0);
});

test.each(["git@example.test:team/r.git", "ssh://git@Example.test/team/r.git"])(
  "a private HTTPS source the user's Git config rewrites to %s signs in over SSH",
  async (rewritten) => {
    const commit = "b".repeat(40);
    const network: { readonly args: readonly string[]; readonly allowed?: string }[] = [];
    const runner = {
      ...makeTestProcessRunner(),
      run: (input: Parameters<ReturnType<typeof makeTestProcessRunner>["run"]>[0]) => {
        if (input.args.includes("--get-url"))
          return Effect.succeed({ exitCode: 0, stdout: rewritten, stderr: "" });
        if (input.args.includes("ls-remote"))
          network.push({
            args: input.args,
            ...(input.env?.GIT_ALLOW_PROTOCOL === undefined ? {} : { allowed: input.env.GIT_ALLOW_PROTOCOL }),
          });
        return Effect.succeed({ exitCode: 0, stdout: `${commit}\tHEAD`, stderr: "" });
      },
    };
    const transport = makeGitTransport(runner, { systemCaPems: () => [], http: fakeStatus(401) });
    expect(await transport.resolve?.({ url: "https://example.test/team/r.git" })).toBe(commit);
    expect(network).toHaveLength(1);
    expect(network[0]?.allowed).toBe("ssh");
    expect(network[0]?.args).not.toContain("http.followRedirects=false");
  },
);

test("aborting an HTTP request never falls back to host Git", async () => {
  let hostCalls = 0;
  const controller = new AbortController();
  const runner = {
    ...makeTestProcessRunner(),
    run: () => {
      hostCalls++;
      return Effect.die("unexpected host Git");
    },
  };
  const entered = Promise.withResolvers<void>();
  const blocked: GitHttpClient = async (signal, run) =>
    run(async () => {
      entered.resolve();
      await new Promise<void>((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
      throw new Error("unreachable");
    });
  const transport = makeGitTransport(runner, { systemCaPems: () => [], http: blocked });
  const pending = transport.resolve?.({ url: "https://example.test/r.git", signal: controller.signal });
  await entered.promise;
  controller.abort(new Error("aborted"));
  await expect(pending).rejects.toThrow("aborted");
  expect(hostCalls).toBe(0);
});

test("host Git absence explains its requirement for SSH", async () => {
  const { ProcessExecError } = await import("@lando/sdk/errors");
  const runner = {
    ...makeTestProcessRunner(),
    run: () =>
      Effect.fail(
        new ProcessExecError({
          cmd: "git",
          message: "spawn failed",
          errno: -2,
          remediation: "Try again",
        }),
      ),
  };
  const transport = makeGitTransport(runner, { systemCaPems: () => [], http });
  await expect(transport.resolve?.({ url: "git@example.test:repo.git" })).rejects.toMatchObject({
    kind: "missing-executable",
    message: "Host Git is required for this source but was not found.",
    remediation: "Install Git on the host and ensure it is on PATH, then retry.",
  });
});

test("server failure body is never returned in diagnostics or sent to host Git", async () => {
  let hostCalls = 0;
  const runner = {
    ...makeTestProcessRunner(),
    run: () => {
      hostCalls++;
      return Effect.die("unexpected host");
    },
  };
  for (const status of [200, 500]) {
    const bad: GitHttpClient = async (_signal, run) =>
      run(async ({ url }) => ({
        url,
        statusCode: status,
        statusMessage: "private-token",
        headers: { "content-type": "text/html" },
        body: (async function* () {
          yield new TextEncoder().encode("private-token");
        })(),
      }));
    const transport = makeGitTransport(runner, { systemCaPems: () => [], http: bad });
    let caught: unknown;
    try {
      await transport.resolve?.({ url: "https://example.test/r.git" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(JSON.stringify(caught)).not.toContain("private-token");
  }
  expect(hostCalls).toBe(0);
});

test("missing host Git after an HTTP authentication challenge names Git as the requirement", async () => {
  const { ProcessExecError } = await import("@lando/sdk/errors");
  const runner = {
    ...makeTestProcessRunner(),
    run: () =>
      Effect.fail(
        new ProcessExecError({
          cmd: "git",
          message: "spawn failed",
          errno: -2,
          remediation: "Try again",
        }),
      ),
  };
  const denied: GitHttpClient = async (_signal, run) =>
    run(async ({ url }) => ({
      url,
      statusCode: 401,
      statusMessage: "Denied",
      headers: {},
      body: (async function* () {})(),
    }));
  const transport = makeGitTransport(runner, { systemCaPems: () => [], http: denied });
  await expect(transport.resolve?.({ url: "https://example.test/r.git" })).rejects.toMatchObject({
    kind: "missing-executable",
    message:
      "https://example.test requires authentication, and Lando needs host Git to use your stored Git credentials.",
  });
});

test("missing bundled HTTP adapter never invokes host Git", async () => {
  const transport = makeGitTransport({
    ...makeTestProcessRunner(),
    run: () => Effect.die("unexpected host Git"),
  });
  const url = "https://example.test/repo.git";
  await expect(transport.resolve?.({ url })).rejects.toMatchObject({
    kind: "fetch-failed",
    message: "Lando's bundled Git HTTP client is unavailable.",
  });
  await expect(transport.fetch({ url, dest: "unused" })).rejects.toMatchObject({ kind: "fetch-failed" });
});

test.each([
  {
    stderr: "fatal: could not read Username for 'https://example.test': terminal prompts disabled",
    expected: {
      kind: "auth",
      message: expect.stringContaining("Git found no working stored credentials"),
      remediation: expect.stringContaining("Store credentials for https://example.test"),
    },
  },
  {
    stderr: "fatal: unable to access 'https://example.test/repo.git/': Connection reset by peer",
    expected: { kind: "fetch-failed", transient: true },
  },
  { stderr: "remote: Repository not found.", expected: { kind: "fetch-failed" } },
])("a credentialed host Git failure keeps its own kind: $stderr", async ({ stderr, expected }) => {
  const url = "https://example.test/repo.git";
  const transport = makeGitTransport(
    {
      ...makeTestProcessRunner(),
      run: (input) => {
        if (input.args.includes("--get-url")) return Effect.succeed({ exitCode: 0, stdout: url, stderr: "" });
        if (input.args.includes("--get-urlmatch"))
          return Effect.succeed({ exitCode: 0, stdout: "false", stderr: "" });
        if (input.args.includes("init")) return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
        return Effect.succeed({ exitCode: 128, stdout: "", stderr });
      },
    },
    { systemCaPems: () => [], http: fakeStatus(401) },
  );
  const error = await transport.resolve?.({ url }).catch((cause: unknown) => cause);
  expect(error).toMatchObject(expected);
  if (expected.kind !== "auth") expect(String((error as Error).message)).not.toContain("stored credentials");
});

test.skipIf(Bun.which("git") === null)(
  "credentialed host Git overrides URL-specific proxy, CA and redirect config",
  async () => {
    const source = "https://example.test/repo.git";
    const effective = "https://example.test/mapped.git";
    const opts = ["-c", `url.${effective}.insteadOf=${source}`];
    for (const url of [source, effective]) {
      opts.push(
        "-c",
        `http.${url}.proxy=http://incorrect.test`,
        "-c",
        `http.${url}.sslCAInfo=/incorrect.pem`,
        "-c",
        `http.${url}.sslCAPath=/incorrect-dir`,
        "-c",
        `http.${url}.sslVerify=false`,
        "-c",
        `http.${url}.followRedirects=true`,
      );
    }
    const native = makeTestProcessRunner();
    const commit = "a".repeat(40);
    const runner = {
      ...native,
      run: (input: Parameters<typeof native.run>[0]) => {
        const index = input.args.indexOf("ls-remote");
        const args = [...opts, ...input.args];
        if (index < 0 || input.args.includes("--get-url")) return native.run({ ...input, args });
        const config = input.args.slice(0, index);
        return Effect.gen(function* () {
          const caFile = input.env?.GIT_SSL_CAINFO;
          const caDir = input.env?.GIT_SSL_CAPATH;
          if (caFile === undefined || caDir === undefined) throw new Error("Missing projected Git CA");
          const expectedSettings = [
            ["http.proxy", "http://trusted.test"],
            ["http.sslCAInfo", caFile],
            ["http.sslCAPath", caDir],
            ["http.sslVerify", "true"],
            ["http.followRedirects", "false"],
          ] as const;
          for (const url of [source, effective]) {
            for (const [key, expected] of expectedSettings) {
              const result = yield* native.run({
                ...input,
                args: [...opts, ...config, "config", "--get-urlmatch", key, url],
              });
              expect(result.exitCode).toBe(0);
              expect(result.stdout.trim()).toBe(expected);
            }
          }
          expect(caFile).toContain("lando-git-trust-");
          expect(caDir).toContain("empty-ca");
          return { exitCode: 0, stdout: `${commit}\tHEAD`, stderr: "" };
        });
      },
    };
    const transport = makeGitTransport(runner, {
      http: fakeStatus(401),
      systemCaPems: () => [],
      trust: { proxy: { https: "http://trusted.test", noProxy: [] }, caPems: ["test-ca"], trustHost: false },
    });
    expect(await transport.resolve?.({ url: source })).toBe(commit);
  },
);

test.skipIf(Bun.which("git") === null || Bun.which("openssl") === null)(
  "credentialed host Git verifies TLS even when GIT_SSL_NO_VERIFY is inherited",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-git-tls-"));
    const key = join(dir, "key.pem");
    const cert = join(dir, "cert.pem");
    const config = join(dir, "gitconfig");
    await writeFile(config, "");
    const generated = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      cert,
    ]);
    if (generated.exitCode !== 0) throw new Error(generated.stderr.toString());
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { key: Bun.file(key), cert: Bun.file(cert) },
      fetch: () => {
        requests += 1;
        return new Response("Credentials required", { status: 401 });
      },
    });
    const inherited = {
      GIT_SSL_NO_VERIFY: process.env.GIT_SSL_NO_VERIFY,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    };
    Object.assign(process.env, {
      GIT_SSL_NO_VERIFY: "1",
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_NOSYSTEM: "1",
    });
    try {
      const url = new URL("/private.git", server.url).href;
      const transport = makeGitTransport(makeTestProcessRunner(), {
        systemCaPems: () => [],
        http: fakeStatus(401),
      });
      await expect(transport.resolve?.({ url })).rejects.toMatchObject({ kind: "fetch-failed" });
      expect(requests).toBe(0);
    } finally {
      for (const [name, value] of Object.entries(inherited)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await server.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  },
);
