import { describe, expect, test } from "bun:test";
import { Result, Schema, SchemaIssue } from "effect";

import { BuildBlock, ServiceConfig } from "../../src/schema/landofile.ts";

const decodeOptions = [{}, { onExcessProperty: "error" }] as const;

const expectAccepted = (input: unknown, expected: typeof BuildBlock.Type): void => {
  for (const options of decodeOptions) {
    expect(Schema.decodeUnknownSync(BuildBlock)(input, options)).toEqual(expected);
    expect(Schema.decodeUnknownSync(ServiceConfig)({ build: input }, options).build).toEqual(expected);
  }
};

const expectRejected = (input: unknown): ReadonlyArray<string> => {
  const messages: string[] = [];
  for (const options of decodeOptions) {
    const result = Schema.decodeUnknownResult(BuildBlock)(input, options);
    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result)) continue;
    messages.push(
      SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue)
        .issues.map(({ path, message }) => `${path?.join(".")}: ${message}`)
        .join("\n"),
    );
  }
  return messages;
};

describe("build step objects", () => {
  test("accepts a single object step with an explicit user", () => {
    // Given
    const input = { artifact: { run: "apt-get update -y", user: "root" } };

    // When / Then
    expectAccepted(input, { artifact: { run: "apt-get update -y", user: "root" } });
  });

  test("accepts a mixed ordered array of string and object steps", () => {
    // Given
    const input = {
      app: ["npm ci", { run: "npm run build" }, { run: "chown -R node /app", user: "1000:1000" }],
    };

    // When / Then
    expectAccepted(input, {
      app: ["npm ci", { run: "npm run build" }, { run: "chown -R node /app", user: "1000:1000" }],
    });
  });

  test("preserves the plain string and string-array forms unchanged", () => {
    // Given / When / Then
    expectAccepted({ artifact: "echo one" }, { artifact: "echo one" });
    expectAccepted({ app: ["echo one", "echo two"] }, { app: ["echo one", "echo two"] });
  });

  test.each([
    ["root", "root"],
    ["a bare name", "node"],
    ["a numeric uid", "1000"],
    ["a uid:gid pair", "1000:1000"],
    ["a user:group pair", "app:staff"],
    ["dots, dashes, and underscores", "build_user.v2-a"],
  ])("accepts %s as a step user", (_label, user) => {
    // Given / When / Then
    expectAccepted({ artifact: { run: "echo hi", user } }, { artifact: { run: "echo hi", user } });
  });

  test("rejects an object step with no run command", () => {
    // Given / When / Then
    expect(expectRejected({ artifact: { user: "root" } }).length).toBeGreaterThan(0);
  });

  test("rejects an empty run command", () => {
    // Given / When / Then
    expect(expectRejected({ artifact: { run: "" } }).length).toBeGreaterThan(0);
  });

  test.each([
    ["an empty user", ""],
    ["a newline injection", "root\nUSER attacker"],
    ["a trailing backslash continuation", "root\\"],
    ["embedded whitespace", "root wheel"],
    ["a leading hyphen", "-root"],
    ["a shell metacharacter", "root;id"],
    ["an empty group", "root:"],
    ["a path separator", "/root"],
  ])("rejects %s as a step user", (_label, user) => {
    // Given / When / Then
    expect(expectRejected({ artifact: { run: "echo hi", user } }).length).toBeGreaterThan(0);
  });

  test("rejects an unknown key on an object step", () => {
    // Given — every Landofile decode path in core decodes with onExcessProperty: "error"
    const result = Schema.decodeUnknownResult(ServiceConfig)(
      { build: { app: { run: "echo hi", cmd: "echo bye" } } },
      { onExcessProperty: "error" },
    );

    // When / Then — the issue path names the offending key, as Landofile diagnostics render it
    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result)) return;
    expect(
      SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue)
        .issues.map(({ path, message }) => `${path?.join(".")}: ${message}`)
        .join("\n"),
    ).toContain("build.app.cmd");
  });

  test("accepts git sources on an image step", () => {
    // Given
    const step = {
      run: "make -C /opt/tool install",
      user: "root",
      sources: [
        { git: "git@github.com:acme/tool.git", ref: "v2.1.0", path: "/opt/tool" },
        { git: "/srv/repos/data.git", path: "/opt/data" },
      ] as const,
    };

    // When / Then
    expectAccepted({ artifact: [step] }, { artifact: [step] });
  });

  test.each([
    ["no sources", []],
    ["a relative path", [{ git: "/srv/tool.git", path: "opt/tool" }]],
    ["a parent segment", [{ git: "/srv/tool.git", path: "/opt/../etc" }]],
    ["an empty repository", [{ git: "", path: "/opt/tool" }]],
    ["an empty ref", [{ git: "/srv/tool.git", ref: "", path: "/opt/tool" }]],
    ["no path", [{ git: "/srv/tool.git" }]],
  ])("rejects an image step with %s", (_label, sources) => {
    // Given / When / Then
    expect(expectRejected({ artifact: { run: "true", sources } }).length).toBeGreaterThan(0);
  });

  test.each([
    "https://github.com/acme/tool.git",
    "http://git.example.test/tool.git",
    "ssh://git@github.com/acme/tool.git",
    "git+ssh://deploy@git.example.test:2222/tool.git",
    "git@github.com:acme/tool.git",
    "github.com:acme/tool.git",
    "file:///srv/repos/tool.git",
    "/srv/repos/tool.git",
    "C:\\repos\\tool.git",
    "git@github.com:acme/tool@v1.git",
    "git@[::1]:acme/tool.git",
    "/Users/me/My Repos/tool.git",
    "/home/josé/repos/tool.git",
    "https://git.example.test/org/tool@v1.git",
    "git@[2001:db8::1]:acme/tool.git",
    "[git@git.example.test:2222]:acme/tool.git",
    "git@github.com:acme/tool@v1/sub.git",
    "github.com:acme/@scope/tool.git",
    "git@github.com:acme/tool+extra=1.git",
    "\\\\server\\share\\repo",
    "C:\\repo",
    "C:\\Users\\me@corp\\tool.git",
    "/home/josé/repo@v1",
    "/srv/a#b",
    "file:///srv/repos/tool@v1.git",
    "file:///C:/repos/tool.git",
    "file://localhost/srv/repos/tool.git",
    "myalias:acme/tool.git",
    "10.0.0.1:acme/tool.git",
    "git@git.example.test:acme/tool@v1.2.3.git",
  ])("accepts the git locator %s", (git) => {
    // Given / When / Then
    const step = { run: "true", sources: [{ git, path: "/opt/tool" }] } as const;
    expectAccepted({ artifact: step }, { artifact: step });
  });

  const canary = "s3cr3t-canary";
  test.each([
    ["an HTTPS user and password", `https://deploy:${canary}@github.com/acme/tool.git`, "credentials"],
    ["an HTTPS token as the user", `https://${canary}@github.com/acme/tool.git`, "credentials"],
    ["an HTTPS token with an empty user", `https://:${canary}@github.com/acme/tool.git`, "credentials"],
    ["an HTTPS user name alone", "https://deploy@bitbucket.org/acme/tool.git", "user name"],
    ["a leading space", ` https://${canary}@github.com/acme/tool.git`, "surrounding spaces"],
    ["a leading tab", `\thttps://${canary}@github.com/acme/tool.git`, "hidden characters"],
    ["a leading newline", `\nhttps://${canary}@github.com/acme/tool.git`, "hidden characters"],
    ["a trailing space", `https://${canary}@github.com/acme/tool.git `, "surrounding spaces"],
    ["remote-helper syntax", `https::https://${canary}@github.com/acme/tool.git`, "file URL"],
    ["an unfetched scheme", `ftps://${canary}@git.example.test/tool.git`, "file URL"],
    ["a git+https user", `git+https://${canary}@github.com/acme/tool.git`, "file URL"],
    ["a slash in the password", `https://deploy:abc/${canary}@github.com/acme/tool.git`, "file URL"],
    ["a token in the query", `https://github.com/acme/tool.git?access_token=${canary}`, "no query"],
    ["a token in an SSH query", `ssh://git@github.com/acme/tool.git?token=${canary}`, "no query"],
    ["a token in a fragment", `https://github.com/acme/tool.git#${canary}`, "fragment"],
    ["a scheme without slashes", `https:${canary}@github.com/acme/tool.git`, "file URL"],
    ["a scheme with backslashes", `https:\\\\${canary}@github.com/acme/tool.git`, "file URL"],
    ["a zero-width space prefix", `\u200Bhttps://${canary}@github.com/acme/tool.git`, "hidden characters"],
    ["a no-break space inside", `https://github.com/acme/\u00A0${canary}.git`, "hidden characters"],
    ["a password in a bracketed host", `[deploy:${canary}@github.com:22]:acme/tool.git`, "credentials"],
    ["an SSH password", `ssh://git:${canary}@github.com/acme/tool.git`, "credentials"],
    ["an encoded SSH password", `ssh://git%3A${canary}@github.com/acme/tool.git`, "credentials"],
    ["an scp-style password", `deploy:${canary}@github.com:acme/tool.git`, "credentials"],
    ["an scp-style password with a slash", `deploy:ab/${canary}@github.com:acme/tool.git`, "credentials"],
    ["an scp-style password ending in a slash", `deploy:${canary}/@github.com:acme/tool.git`, "credentials"],
    ["an scp-style base64 password", `deploy:${canary}+a/b=@github.com:acme/tool.git`, "credentials"],
    [
      "an scp-style percent-encoded password",
      `deploy:${canary}%2Fa%40b@github.com:acme/tool.git`,
      "credentials",
    ],
    ["an scp-style password with an @", `deploy:${canary}@x@github.com:acme/tool.git`, "credentials"],
    ["an scp-style password with a colon", `deploy:${canary}:x/y@github.com:acme/tool.git`, "credentials"],
    [
      "a slashed scp-style password with a user",
      `git@deploy:ab/${canary}@github.com:acme/tool.git`,
      "credentials",
    ],
    ["a token in an scp-style query", `git@github.com:acme/tool.git?token=${canary}`, "no query"],
    ["a token in an scp-style fragment", `git@github.com:acme/tool.git#${canary}`, "fragment"],
    ["a protocol-relative password", `//deploy:${canary}@github.com/acme/tool.git`, "file URL"],
    ["a protocol-relative token", `//${canary}@github.com/acme/tool.git`, "file URL"],
    ["three leading slashes", `///${canary}`, "file URL"],
    ["a mixed-slash prefix", `/\\${canary}@github.com/acme/tool.git`, "file URL"],
    ["a UNC password", `\\\\deploy:${canary}@github.com\\share`, "credentials"],
    ["a UNC user", `\\\\${canary}@github.com\\share`, "file URL"],
    ["a UNC query", `\\\\server\\share\\repo?token=${canary}`, "no query"],
    ["a UNC fragment", `\\\\server\\share\\repo#${canary}`, "fragment"],
    ["a UNC path without a share", `\\\\${canary}`, "file URL"],
    ["a local path holding a password", `/srv/deploy:ab/${canary}@github.com/tool.git`, "credentials"],
    ["a drive path holding a password", `C:\\deploy:${canary}@github.com\\tool.git`, "credentials"],
    ["a file URL path holding a password", `file:///srv/deploy:${canary}@github.com/tool.git`, "credentials"],
    [
      "a localhost file URL holding a password",
      `file://localhost/srv/deploy:${canary}@host/tool.git`,
      "credentials",
    ],
    ["a file URL drive path holding a password", `file:///C:/deploy:${canary}@host/tool.git`, "credentials"],
    ["a percent-encoded file URL password", `file:///srv/deploy%3A${canary}%40host/tool.git`, "credentials"],
    ["a malformed file URL escape", `file:///srv/${canary}%E0%A4%A`, "file URL"],
    ["an scp host named like a scheme", `git:${canary}@github.com:acme/tool.git`, "file URL"],
    ["a relative path", "../shared/tool.git", "absolute"],
    ["a bare relative name", "tool.git", "absolute"],
    ["a dot path", "./vendor/tool.git", "absolute"],
    ["a home path", "~/repos/tool.git", "absolute"],
    ["a Windows drive-relative path", "C:repos\\tool.git", "absolute"],
  ])("rejects a git locator with %s without echoing it", (_label, git, expected) => {
    // Given / When
    const messages = expectRejected({ artifact: { run: "true", sources: [{ git, path: "/opt/tool" }] } });

    // Then
    expect(messages.length).toBe(2);
    for (const message of messages) {
      expect(message).toContain("artifact.sources.0.git");
      expect(message).toContain(expected);
      expect(message).not.toContain(canary);
    }
  });

  const passwords = [
    canary,
    `ab/${canary}`,
    `${canary}@x`,
    `${canary}:x`,
    `${canary}%2Fx`,
    `${canary}+a/b=`,
  ] as const;
  const userinfoShapes = [
    (password: string) => `deploy:${password}@github.com/acme/tool.git`,
    (password: string) => `deploy:${password}@github.com`,
    (password: string) => `deploy:${password}@localhost/acme/tool.git`,
    (password: string) => `first.last:${password}@10.0.0.1/acme/tool.git`,
    (password: string) => `first.last:${password}@github.com`,
    (password: string) => `first.last:${password}@[::1]/acme/tool.git`,
  ] as const;
  test.each(passwords.flatMap((password) => userinfoShapes.map((shape) => shape(password))))(
    "rejects the userinfo-shaped locator %s as a credential without echoing it",
    (git) => {
      // Given / When
      const messages = expectRejected({ artifact: { run: "true", sources: [{ git, path: "/opt/tool" }] } });

      // Then
      expect(messages.length).toBe(2);
      for (const message of messages) {
        expect(message).toContain("credentials");
        expect(message).not.toContain(canary);
      }
    },
  );

  test("rejects git sources on an app step", () => {
    // Given — every Landofile decode path in core decodes with onExcessProperty: "error"
    const result = Schema.decodeUnknownResult(ServiceConfig)(
      { build: { app: { run: "true", sources: [{ git: "/srv/tool.git", path: "/opt/tool" }] } } },
      { onExcessProperty: "error" },
    );

    // When / Then
    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result)) return;
    expect(
      SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue)
        .issues.map(({ path }) => path?.join("."))
        .join("\n"),
    ).toContain("build.app.sources");
  });

  test("accepts git sources on an image step beside a Dockerfile build", () => {
    // Given / When / Then
    const step = { run: "true", sources: [{ git: "/srv/repos/tool.git", path: "/opt/tool" }] } as const;
    expectAccepted(
      { context: ".", dockerfile: "Dockerfile", artifact: [step] },
      { context: ".", dockerfile: "Dockerfile", artifact: [step] },
    );
  });

  test("rejects git sources on a prepare step", () => {
    // Given — every Landofile decode path in core decodes with onExcessProperty: "error"
    const result = Schema.decodeUnknownResult(ServiceConfig)(
      { build: { prepare: { run: "true", sources: [{ git: "/srv/tool.git", path: "/opt/tool" }] } } },
      { onExcessProperty: "error" },
    );

    // When / Then
    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result)) return;
    expect(
      SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue)
        .issues.map(({ path }) => path?.join("."))
        .join("\n"),
    ).toContain("build.prepare.sources");
  });

  test("keeps object steps beside a Dockerfile build", () => {
    // Given / When / Then
    expectAccepted(
      { context: ".", artifact: { run: "echo hi", user: "root" } },
      { context: ".", artifact: { run: "echo hi", user: "root" } },
    );
  });
});
