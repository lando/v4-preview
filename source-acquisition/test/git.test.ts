import { describe, expect, test } from "bun:test";
import { access, mkdtemp, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeHostGitTransport } from "@lando/git/transport";
import { GitTransportError } from "@lando/git/transport-error";
import { Effect } from "effect";
import { SourceAcquisitionError } from "../src/errors.ts";
import {
  disposeTestSourceStore,
  makeTestProcessRunner,
  makeTestSourceStore,
  withTestSession,
  withTestSources,
} from "../src/testing.ts";
import { makeBareGitRepo, makeFakeGitTransport } from "./support.ts";

const FULL_SHA = "a".repeat(40);

describe("makeHostGitTransport (Bun ProcessRunner)", () => {
  test("floating ref from bare repo strips .git and preserves bytes", async () => {
    const repo = await makeBareGitRepo({
      "readme.txt": "hello-git\n",
      "bin/run.sh": "#!/bin/sh\necho hi\n",
    });
    const destRoot = await mkdtemp(join(tmpdir(), "lando-git-dest-"));
    try {
      const transport = makeHostGitTransport(makeTestProcessRunner());
      const dest = join(destRoot, "tree");
      const { commit } = await transport.fetch({ url: repo.bare, ref: "main", dest });
      expect(commit).toBe(repo.commit);
      expect(await readFile(join(dest, "readme.txt"), "utf8")).toBe("hello-git\n");
      expect(await readlink(join(dest, "sym-link"))).toBe("sym-target");
      await expect(access(join(dest, ".git"))).rejects.toThrow();
    } finally {
      await rm(destRoot, { recursive: true, force: true });
      await repo.cleanup();
    }
  });

  test("exact SHA ref fetch returns that commit", async () => {
    const repo = await makeBareGitRepo({ "a.txt": "a\n" });
    const destRoot = await mkdtemp(join(tmpdir(), "lando-git-sha-"));
    try {
      const transport = makeHostGitTransport(makeTestProcessRunner());
      const dest = join(destRoot, "tree");
      const { commit } = await transport.fetch({ url: repo.bare, ref: repo.commit, dest });
      expect(commit.toLowerCase()).toBe(repo.commit.toLowerCase());
    } finally {
      await rm(destRoot, { recursive: true, force: true });
      await repo.cleanup();
    }
  });

  test("rejects invalid git ref before spawn", async () => {
    let spawned = 0;
    const transport = makeHostGitTransport({
      ...makeTestProcessRunner(),
      run: () => {
        spawned += 1;
        return Effect.die("host Git must not run");
      },
    });
    await expect(
      transport.fetch({ url: "/tmp/nope", ref: "feat/../x", dest: "/tmp/out" }),
    ).rejects.toMatchObject({ kind: "invalid-locator" });
    expect(spawned).toBe(0);
  });

  test("a missing host Git executable is reported as missing-executable", async () => {
    const previous = process.env.PATH;
    process.env.PATH = join(tmpdir(), "lando-no-git-on-path");
    try {
      const transport = makeHostGitTransport(makeTestProcessRunner());
      await expect(transport.resolve({ url: "git@example.test:repo.git" })).rejects.toMatchObject({
        kind: "missing-executable",
        remediation: "Install Git on the host and ensure it is on PATH, then retry.",
      });
    } finally {
      process.env.PATH = previous;
    }
  });

  test("user Git config cannot widen the one protocol a source URL names", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-git-protocol-"));
    const marker = join(root, "ext-ran");
    const config = join(root, "gitconfig");
    await writeFile(
      config,
      `[protocol "ext"]\n\tallow = always\n[url "ext::sh -c touch% ${marker}% #"]\n\tinsteadOf = ssh://rewritten.test/\n`,
    );
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = config;
    try {
      const transport = makeHostGitTransport(makeTestProcessRunner());
      await expect(transport.resolve?.({ url: "ssh://rewritten.test/repo.git" })).rejects.toMatchObject({
        kind: "fetch-failed",
      });
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each(["ext::sh -c touch% /tmp/lando-ext", "fd::3", "ftp://example.test/repo.git"])(
    "rejects %s before host Git runs",
    async (url) => {
      let spawned = 0;
      const transport = makeHostGitTransport({
        ...makeTestProcessRunner(),
        run: () => {
          spawned += 1;
          return Effect.die("host Git must not run");
        },
      });
      await expect(transport.resolve?.({ url })).rejects.toMatchObject({ kind: "invalid-locator" });
      await expect(transport.fetch({ url, dest: "/tmp/unused" })).rejects.toMatchObject({
        kind: "invalid-locator",
      });
      expect(spawned).toBe(0);
    },
  );

  test.each([
    ["git@[::1]:team/repo.git", "ssh"],
    ["/srv/a::b/repo.git", "file"],
    ["C:\\repos\\recipe", "file"],
    ["C:/repos/recipe", "file"],
    ["git+ssh://git@example.test/repo.git", "ssh"],
    ["http://example.test/repo.git", "http:https"],
  ])("host Git for %s may use only %s", async (url, allowed) => {
    const seen: (string | undefined)[] = [];
    const transport = makeHostGitTransport({
      ...makeTestProcessRunner(),
      run: (input) => {
        seen.push(input.env?.GIT_ALLOW_PROTOCOL);
        return Effect.succeed({ exitCode: 0, stdout: `${"a".repeat(40)}\tHEAD`, stderr: "" });
      },
    });
    await transport.resolve?.({ url });
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([allowed]));
  });

  test.skipIf(Bun.which("openssl") === null).each([
    { from: "https", to: "http", followed: false },
    { from: "http", to: "https", followed: true },
  ])("a $from source redirected to $to is followed: $followed", async ({ from, to, followed }) => {
    const root = await mkdtemp(join(tmpdir(), "lando-git-redirect-"));
    const key = join(root, "key.pem");
    const cert = join(root, "cert.pem");
    const config = join(root, "gitconfig");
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
    const serve = (protocol: string, fetch: (request: Request) => Response) =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch,
        ...(protocol === "https" ? { tls: { key: Bun.file(key), cert: Bun.file(cert) } } : {}),
      });
    let reached = 0;
    const target = serve(to, () => {
      reached += 1;
      return new Response("not a git server", { status: 404 });
    });
    const source = serve(from, (request) => {
      const next = new URL(request.url);
      next.protocol = `${to}:`;
      next.port = String(target.port);
      return Response.redirect(next.href, 302);
    });
    const inherited = {
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    };
    Object.assign(process.env, { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" });
    try {
      const transport = makeHostGitTransport(makeTestProcessRunner(), {
        systemCaPems: () => [],
        trust: { proxy: { noProxy: [] }, caPems: [await readFile(cert, "utf8")], trustHost: false },
      });
      await expect(
        transport.resolve?.({ url: new URL("/repo.git", source.url).href }),
      ).rejects.toBeInstanceOf(GitTransportError);
      expect(reached > 0).toBe(followed);
    } finally {
      for (const [name, value] of Object.entries(inherited)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await Promise.all([source.stop(true), target.stop(true)]);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("unreachable remote is fetch-failed or auth", async () => {
    const destRoot = await mkdtemp(join(tmpdir(), "lando-git-auth-"));
    try {
      const transport = makeHostGitTransport(makeTestProcessRunner());
      const result = transport.fetch({
        url: "https://127.0.0.1:1/does-not-exist.git",
        ref: "main",
        dest: join(destRoot, "tree"),
      });
      await expect(result).rejects.toBeInstanceOf(GitTransportError);
      await expect(result).rejects.toHaveProperty("kind", expect.stringMatching(/^(?:fetch-failed|auth)$/u));
    } finally {
      await rm(destRoot, { recursive: true, force: true });
    }
  });
});

describe("SourceSession git acquisition", () => {
  test("floating refs are fetched again even when the last commit is cached", async () => {
    const git = makeFakeGitTransport();
    git.setRef("main", FULL_SHA, { version: "first" });
    await withTestSources({ git: git.transport }, ({ session }) =>
      Effect.gen(function* () {
        yield* session.acquireGit({ url: "https://example.test/r.git", ref: "main" });
        git.setRef("main", "b".repeat(40), { version: "second" });
        const latest = yield* session.acquireGit({ url: "https://example.test/r.git", ref: "main" });
        expect(latest.pin.commit).toBe("b".repeat(40));
        expect(git.calls).toHaveLength(2);
        expect(yield* Effect.promise(() => readFile(join(latest.root, "version"), "utf8"))).toBe("second");
      }),
    );
  });

  test("exact-commit materialization rejects a transport returning another commit", async () => {
    const git = makeFakeGitTransport();
    git.setRef(FULL_SHA, "b".repeat(40), { version: "wrong" });
    await withTestSources({ git: git.transport }, ({ session }) =>
      Effect.gen(function* () {
        const result = yield* Effect.result(
          session.materializeGit({ url: "https://example.test/r.git", commit: FULL_SHA }),
        );
        expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "fetch-failed" } });
        expect(yield* session.openGit("b".repeat(40))).toBeUndefined();
      }),
    );
  });

  test("floating ref acquire publishes tree without .git", async () => {
    const git = makeFakeGitTransport();
    git.setRef("main", FULL_SHA, { "readme.txt": "from-main\n" });

    await withTestSources({ git: git.transport }, ({ session, root }) =>
      Effect.gen(function* () {
        const snap = yield* session.acquireGit({ url: "https://example.test/repo.git", ref: "main" });
        expect(snap.key).toEqual({ kind: "git", commit: FULL_SHA });
        expect(yield* Effect.promise(() => readFile(join(snap.root, "readme.txt"), "utf8"))).toBe(
          "from-main\n",
        );
        yield* Effect.promise(() =>
          access(join(snap.root, ".git")).then(
            () => {
              throw new Error("expected missing .git");
            },
            () => undefined,
          ),
        );
        expect(git.calls).toHaveLength(1);
        const opened = yield* session.openGit(FULL_SHA);
        expect(opened?.root).toBe(snap.root);
        const again = yield* session.acquireGit({
          url: "https://example.test/repo.git",
          ref: FULL_SHA,
        });
        expect(again.root).toBe(snap.root);
        expect(git.calls).toHaveLength(1);
        const leases = yield* Effect.promise(() => readdir(join(root, ".leases")));
        expect(leases.length).toBe(1);
      }),
    );
  });

  test("materializeGit exact pin uses cache when warm", async () => {
    const git = makeFakeGitTransport();
    git.setRef(FULL_SHA, FULL_SHA, { "p.txt": "pinned\n" });

    await withTestSources({ git: git.transport }, ({ session }) =>
      Effect.gen(function* () {
        yield* session.materializeGit({ url: "https://example.test/r.git", commit: FULL_SHA });
        expect(git.calls).toHaveLength(1);
        yield* session.materializeGit({ url: "https://example.test/r.git", commit: FULL_SHA });
        expect(git.calls).toHaveLength(1);
      }),
    );
  });

  test("stale fallback returns prior commit and invokes callback", async () => {
    const git = makeFakeGitTransport();
    git.setRef("main", FULL_SHA, { "ok.txt": "ok\n" });
    const stale: string[] = [];

    await withTestSources({ git: git.transport }, ({ session }) =>
      Effect.gen(function* () {
        yield* session.acquireGit({ url: "https://example.test/stale.git", ref: "main" });
        git.nextError = new SourceAcquisitionError({
          kind: "fetch-failed",
          transient: true,
          source: "https://example.test/stale.git",
          message: "Network down",
          remediation: "Check network and retry.",
        });
        const snap = yield* session.acquireGit(
          { url: "https://example.test/stale.git", ref: "main" },
          { onStaleFallback: (commit) => void stale.push(commit) },
        );
        expect(snap.key).toEqual({ kind: "git", commit: FULL_SHA });
        expect(stale).toEqual([FULL_SHA]);
      }),
    );
  });

  test("stale fallback never reuses a commit cached for a different URL and ref", async () => {
    const git = makeFakeGitTransport();
    git.setRef("branch#main", FULL_SHA, { "first.txt": "first\n" });
    const primed = { url: "https://example.test/recipe.git", ref: "branch#main" };
    const other = { url: "https://example.test/recipe.git#branch", ref: "main" };
    const networkDown = () =>
      new SourceAcquisitionError({
        kind: "fetch-failed",
        transient: true,
        source: "https://example.test/recipe.git",
        message: "network down",
        remediation: "Check the connection and retry.",
      });
    const stale: string[] = [];

    await withTestSources({ git: git.transport }, ({ session }) =>
      Effect.gen(function* () {
        yield* session.acquireGit(primed);
        git.nextError = networkDown();
        const result = yield* Effect.result(
          session.acquireGit(other, { onStaleFallback: (commit) => void stale.push(commit) }),
        );
        expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "fetch-failed" } });
        expect(stale).toEqual([]);
        git.nextError = networkDown();
        const reopened = yield* session.acquireGit(primed, {
          onStaleFallback: (commit) => void stale.push(commit),
        });
        expect(reopened.key).toEqual({ kind: "git", commit: FULL_SHA });
        expect(stale).toEqual([FULL_SHA]);
      }),
    );
  });

  test.each([
    ["ssh: connect to host example.test port 22: Connection timed out", [FULL_SHA]],
    ["ssh: Could not resolve hostname example.test: Temporary failure in name resolution", [FULL_SHA]],
    [
      "ssh: Could not resolve hostname example.test: nodename nor servname provided, or not known",
      [FULL_SHA],
    ],
    ["ERROR: Repository not found.\nfatal: Could not read from remote repository.", []],
  ])("an SSH fetch failure %j falls back only when temporary", async (stderr, expected) => {
    const git = makeFakeGitTransport();
    const locator = { url: "git@example.test:team/repo.git", ref: "main" };
    git.setRef(locator.ref, FULL_SHA, { "cached.txt": "ok" });
    const stale: string[] = [];
    await withTestSources({ git: git.transport }, ({ session }) =>
      Effect.gen(function* () {
        yield* session.acquireGit(locator);
        git.nextError = new Error(stderr);
        const result = yield* Effect.result(
          session.acquireGit(locator, { onStaleFallback: (commit) => void stale.push(commit) }),
        );
        expect(result._tag).toBe(expected.length === 0 ? "Failure" : "Success");
        expect(stale).toEqual(expected);
      }),
    );
  });

  test("auth-tagged transport error preserves auth kind without stale fallback", async () => {
    const git = makeFakeGitTransport();
    git.nextError = Object.assign(new Error("Authentication failed: publickey"), {
      kind: "auth",
    });

    await withTestSources({ git: git.transport }, ({ session }) =>
      Effect.gen(function* () {
        const result = yield* Effect.result(
          session.acquireGit(
            { url: "https://example.test/private.git", ref: "main" },
            { onStaleFallback: () => undefined },
          ),
        );
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.kind).toBe("auth");
        }
      }),
    );
  });

  test.each(["missing-executable", "auth", "integrity-mismatch"])(
    "%s errors never use a previously cached stale ref",
    async (kind) => {
      const git = makeFakeGitTransport();
      git.setRef("main", FULL_SHA, { "cached.txt": "ok" });
      const stale: string[] = [];
      await withTestSources({ git: git.transport }, ({ session }) =>
        Effect.gen(function* () {
          yield* session.acquireGit({ url: "https://example.test/private.git", ref: "main" });
          git.nextError = Object.assign(new Error(kind), { kind });
          const result = yield* Effect.result(
            session.acquireGit(
              { url: "https://example.test/private.git", ref: "main" },
              { onStaleFallback: (commit) => void stale.push(commit) },
            ),
          );
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") expect(result.failure.kind).toBe(kind);
          expect(stale).toEqual([]);
        }),
      );
    },
  );

  test("a malformed remote commit cannot reopen a cached ref", async () => {
    const git = makeFakeGitTransport();
    const locator = { url: "https://example.test/repo.git", ref: "main" };
    git.setRef(locator.ref, FULL_SHA, { "cached.txt": "ok" });
    await withTestSources({ git: git.transport }, ({ session }) =>
      Effect.gen(function* () {
        yield* session.acquireGit(locator);
        git.setRef(locator.ref, "invalid-commit", { "new.txt": "invalid" });
        const result = yield* Effect.result(
          session.acquireGit(locator, {
            onStaleFallback: () => {
              throw new Error("unexpected stale cache");
            },
          }),
        );
        expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "integrity-mismatch" } });
      }),
    );
  });

  test("lease removed when session scope closes", async () => {
    const git = makeFakeGitTransport();
    git.setRef("main", FULL_SHA, { "x.txt": "x\n" });
    const fixture = await makeTestSourceStore({ git: git.transport });
    try {
      await Effect.runPromise(
        withTestSession(fixture.store, (session) =>
          Effect.gen(function* () {
            yield* session.acquireGit({ url: "https://example.test/r.git", ref: "main" });
            const leases = yield* Effect.promise(() => readdir(join(fixture.root, ".leases")));
            expect(leases.length).toBe(1);
          }),
        ),
      );
      const after = await readdir(join(fixture.root, ".leases"));
      expect(after).toEqual([]);
    } finally {
      await disposeTestSourceStore(fixture);
    }
  });
});
