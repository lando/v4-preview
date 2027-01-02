import { expect } from "bun:test";
import { ok } from "node:assert/strict";
import { mkdir, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../scripts/guides/guide-case.ts";

const heading = "Garden journal checkout";
const editedHeading = "Garden journal after a host edit";
const postTitle = "A note from the greenhouse";
const postBody = "The first seedlings are ready.";
const postSlug = "notes-from-the-greenhouse";
const execGhost = ["exec", "ghost", "--"] as const;
const themeFiles = {
  "package.json": `${JSON.stringify({
    name: "garden-journal",
    description: "An existing Ghost theme with its own identity",
    version: "2.1.0",
    keywords: ["ghost-theme"],
    author: { name: "Garden Journal", email: "author@example.com" },
    engines: { ghost: ">=6.0.0" },
  })}\n`,
  "default.hbs": `<!doctype html><html lang="{{@site.locale}}">
<head><title>{{meta_title}}</title><link rel="stylesheet" href="{{asset "css/journal.css"}}">{{ghost_head}}</head>
<body class="{{body_class}}">{{{body}}}{{ghost_foot}}</body></html>\n`,
  "index.hbs": `{{!< default}}
<main class="garden-journal"><h1>${heading}</h1>
{{#foreach posts}}<a href="{{url}}">{{title}}</a>{{/foreach}}</main>\n`,
  "post.hbs": `{{!< default}}
{{#post}}<article class="garden-note"><h1>{{title}}</h1>{{content}}</article>{{/post}}\n`,
  "assets/css/journal.css":
    ".garden-journal { color: seagreen; }\n.kg-width-wide { max-width: 1040px; }\n.kg-width-full { max-width: 100%; }\n",
} as const;

// Credentials travel over stdin; the cookie and email code stay out of argv and transcripts.
const ownerVisit = `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
const parseJson = (text) => {
  try { return JSON.parse(text); } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error("The sign-in client received invalid JSON");
  }
};
const [visit, postTitle, postBody, postSlug] = process.argv.slice(1);
const { email, password } = parseJson(readFileSync(0, "utf8"));
const { origin, protocol } = new URL(process.env.url);
assert.equal(protocol, "https:");
const api = origin + "/ghost/api/admin/";
const setupUrl = "http://127.0.0.1:2368/ghost/api/admin/authentication/setup/";
const inbox = new URL("http://inbox:8025/api/v1/search");
inbox.searchParams.set("query", "to:" + email);
const headers = { "content-type": "application/json", origin };
const request = (url, options) =>
  fetch(url, { redirect: "error", ...options, signal: options?.signal ?? AbortSignal.timeout(30000) });
const json = async (response) => parseJson(await response.text());
const ownerMail = async (signal) => {
  const response = await request(inbox, { signal });
  assert.equal(response.status, 200, "The app-local inbox did not answer");
  return (await json(response)).messages.filter((message) => message.To.some((to) => to.Address === email));
};
const cookies = (response) => response.headers.getSetCookie().map((entry) => entry.split(";")[0]).join("; ");
if (visit === "setup") {
  const status = await request(setupUrl);
  assert.equal(status.status, 200, "Reading the setup state failed");
  assert.equal((await json(status)).setup[0].status, false, "The checkout did not start with a fresh site");
  const setup = await request(setupUrl, {
    method: "POST", headers,
    body: JSON.stringify({ setup: [{ name: "Garden Owner", email, password, blogTitle: "Garden Journal" }] }),
  });
  assert.equal(setup.status, 201, "Creating the owner account failed");
}

const before = visit === "returning" ? new Set((await ownerMail()).map((message) => message.ID)) : undefined;
const login = await request(api + "session/", {
  method: "POST", headers,
  body: JSON.stringify({ username: email, password }),
});
assert.equal(login.status, before ? 403 : 201, "Ghost sign-in returned an unexpected status");
let cookie = cookies(login);
if (before) {
  assert.ok((await json(login)).errors.some((error) => error.code === "2FA_NEW_DEVICE_DETECTED"),
    "Ghost did not request device verification");
  assert.ok(cookie, "Ghost did not issue a pending session");
  const mailDeadline = AbortSignal.timeout(5000);
  const freshMail = async () => (await ownerMail(mailDeadline)).filter((message) => !before.has(message.ID));
  let fresh = await freshMail();
  while (fresh.length === 0 && !mailDeadline.aborted) {
    await sleep(250);
    if (!mailDeadline.aborted) fresh = await freshMail();
  }
  assert.equal(fresh.length, 1, "Returning sign-in did not deliver exactly one new email to the owner");
  const token = /\\b\\d{6}\\b/u.exec(fresh[0].Subject)?.[0];
  assert.ok(token, "The verification email did not contain a code");
  const verified = await request(api + "session/verify/", {
    method: "PUT", headers: { ...headers, cookie },
    body: JSON.stringify({ token }),
  });
  assert.equal(verified.status, 200, "Ghost did not accept the emailed code");
  cookie = cookies(verified);
}
assert.ok(cookie, "Ghost did not issue an authenticated session");
const authenticated = { ...headers, cookie };
const identity = await request(api + "users/me/?include=roles", { headers: authenticated });
assert.equal(identity.status, 200, "The session could not open Ghost Admin");
const owner = (await json(identity)).users[0];
assert.ok(owner?.email === email && owner.roles.some((role) => role.name === "Owner"),
  "The authenticated account is not the original owner");
if (visit === "setup") {
  const activation = await request(api + "themes/local-theme/activate/", { method: "PUT", headers: authenticated });
  assert.equal(activation.status, 200, "Activating the adopted theme failed");
  const post = await request(api + "posts/?source=html", {
    method: "POST", headers: authenticated,
    body: JSON.stringify({ posts: [{ title: postTitle, slug: postSlug, html: "<p>" + postBody + "</p>", status: "published" }] }),
  });
  assert.equal(post.status, 201, "Publishing the owner's post failed");
}
`;

const checkRoutes = `
import assert from "node:assert/strict";
for (const [path, ...markers] of JSON.parse(process.argv[1])) {
  const url = new URL(path, process.env.url);
  assert.equal(url.protocol, "https:");
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30000) });
  assert.equal(response.status, 200, "Unexpected status from " + path);
  const body = await response.text();
  for (const marker of markers) assert.ok(body.includes(marker), path + " did not serve " + marker);
}
`;

const lifecycle = [
  [["restart"]],
  [["stop"], ["start"]],
  [["rebuild", "-y"]],
  [["destroy", "--keep-data", "--yes"], ["start"]],
] as const;

export const cases: readonly GuideCase[] = [
  {
    id: "theme-lifecycle",
    reason: "An adopted theme and post survive recreation, and owner verification uses SMTP port 2525",
    tags: ["ghost", "lifecycle"],
    layer: "e2e",
    timeout: 600000,
    run: (context) =>
      Effect.gen(function* () {
        const root = context.testDir;
        const nested = join(root, "assets", "css");
        const credentials = JSON.stringify({
          email: `ghost-guide-${crypto.randomUUID()}@example.com`,
          password: `G6!${crypto.randomUUID()}`,
        });
        const run = Effect.fnUntraced(function* (args: readonly string[], cwd?: string, exit = 0) {
          const result = yield* context.runCli(args, cwd === undefined ? undefined : { cwd });
          expect(result.exitCode, `${args[0]}: ${result.stdout}${result.stderr}`).toBe(exit);
          return result;
        });
        const nodeArgs = (source: string, args: readonly string[]) => [
          ...execGhost,
          "sh",
          "-c",
          'NODE_EXTRA_CA_CERTS="$LANDO_LOCAL_CA_CERT" exec node --input-type=module --eval "$@"',
          "ghost-guide",
          source,
          "--",
          ...args,
        ];
        const visit = (phase: "setup" | "returning") =>
          Effect.gen(function* () {
            const args = nodeArgs(ownerVisit, [phase, postTitle, postBody, postSlug]);
            const child = yield* context.startCli(args, { stdin: "pipe" });
            yield* child.write(credentials);
            yield* child.closeInput;
            const result = yield* child.result;
            expect(result.exitCode, `${phase}: ${result.stderr}`).toBe(0);
          }).pipe(Effect.scoped, context.hidden);
        const edit = themeFiles["index.hbs"].replace(heading, editedHeading);
        const checkCheckout = (index: string) =>
          Effect.tryPromise(async () => {
            for (const [path, bytes] of Object.entries({ ...themeFiles, "index.hbs": index }))
              expect(await Bun.file(join(root, path)).text(), `${path} changed`).toBe(bytes);
          });
        const home = (title: string) => ["/", `<h1>${title}</h1>`, postTitle, "/assets/css/journal.css"];
        const check = (...routes: readonly (readonly string[])[]) =>
          run(nodeArgs(checkRoutes, [JSON.stringify(routes)]));
        yield* Effect.tryPromise(async () => {
          await mkdir(nested, { recursive: true });
          for (const [path, contents] of Object.entries(themeFiles))
            await Bun.write(join(root, path), contents);
          expect(await Bun.file(join(root, ".lando.yml")).exists()).toBe(false);
        });
        yield* run(["init", ".", "--recipe", "ghost-theme", "--name=ghost-checkout", "--yes"]);
        yield* Effect.addFinalizer(() => run(["destroy", "-y", "--purge"]).pipe(Effect.orDie));
        yield* checkCheckout(themeFiles["index.hbs"]);
        const smtpOverride = "services:\n  inbox:\n    port: 2525\n";
        yield* Effect.tryPromise(() => Bun.write(join(root, ".lando.local.yml"), smtpOverride));
        yield* run(["start"]);
        const { stdout: identity } = yield* run([
          "info",
          "--jq",
          '.result.services[] | select(.service == "ghost") | [.provider, (.projectUser != null | tostring), (.projectUserExplanation.state // "")] | join(":")',
        ]);
        const [provider, mapping, absence] = identity.trim().split(":");
        const mapped = mapping === "true";
        expect(provider).toBeTruthy();
        const managedLinux = provider === "lando" && process.platform === "linux";
        if (managedLinux && process.getuid?.() !== 0) expect(mapping, identity).toBe("true");
        if (mapped) {
          yield* run([...execGhost, "touch", ".write-check"]);
          yield* Effect.tryPromise(() => stat(join(root, ".write-check")));
        } else expect(`${mapping}:${absence}`, identity).toBe("false:provider-unsupported");

        yield* visit("setup");
        yield* check(home(heading), ["/assets/css/journal.css", ".garden-journal"]);
        yield* Effect.tryPromise(() => Bun.write(join(root, "index.hbs"), edit));
        yield* check(home(editedHeading));
        for (const commands of lifecycle) {
          for (const args of commands) yield* run(args);
          yield* check(home(editedHeading), [`/${postSlug}/`, 'class="garden-note"', postTitle, postBody]);
        }
        yield* visit("returning");
        yield* checkCheckout(edit);
        if (mapped && process.platform === "linux") {
          ok(process.getuid && process.getgid, "Linux must report the host UID and GID");
          const expected = { uid: process.getuid(), gid: process.getgid() };
          yield* Effect.tryPromise(async () => {
            for (const path of [".", ...(await readdir(root, { recursive: true }))]) {
              const { uid, gid } = await stat(join(root, path));
              expect({ uid, gid }, `${path} must belong to the host user`).toEqual(expected);
            }
          });
        }

        const valid = yield* run(["gscan"], nested);
        expect(valid.stdout + valid.stderr).toMatch(/\bWarning:/u);
        const postTemplate = join(root, "post.hbs");
        const invalid = yield* Effect.acquireUseRelease(
          Effect.tryPromise(() => unlink(postTemplate)),
          () => run(["gscan"], nested, 1),
          () => Effect.tryPromise(() => Bun.write(postTemplate, themeFiles["post.hbs"])).pipe(Effect.orDie),
        );
        expect(invalid.stdout + invalid.stderr).toMatch(/\bpost\.hbs\b/u);
      }),
  },
];
