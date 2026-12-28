import { expect, test } from "bun:test";
import { parseLandofile } from "@lando/sdk/landofile";
import { Effect } from "effect";
import { fragmentIssues } from "../src/lint-fragments.ts";
import type { SourceDocument } from "../src/provenance.ts";
import { landofileSourceDigest } from "../src/source-file.ts";

const file = "/app/.lando.yml";
const document = (content: string): SourceDocument => ({
  file,
  form: "yaml",
  layer: "canonical",
  document: Effect.runSync(parseLandofile({ file, cwd: "/app", content })),
  content,
  digest: landofileSourceDigest(new TextEncoder().encode(content)),
});
const fragment = (body: string): SourceDocument =>
  document(`name: demo\nservices:\n  web:\n    type: compose\n    image: alpine\n${body}\n`);
const service = (body: string): SourceDocument =>
  document(`name: demo\nservices:\n  web:\n    type: compose\n${body}\n`);

const shellWarnings = (source: SourceDocument) =>
  fragmentIssues(source).issues.filter(({ rule }) => rule === "landofile.literal-shell-parameter");

test.each([
  ["map value", "    environment:\n      DB_HOST: $DB_HOST", "DB_HOST", 7, 16],
  ["block list assignment", "    environment:\n      - A=$_b2", 0, 7, 9],
  ["flow list assignment", "    environment: [A=$B]", 0, 6, 19],
  ["override value", '    environment:\n      DB_HOST: !override "$DB_HOST"', "DB_HOST", 7, 26],
  ["override map", "    environment: !override\n      A: $B", "A", 7, 10],
] as const)("locates the authored scalar in a service environment %s", (_label, body, key, line, column) => {
  const path = ["services", "web", "environment", key];
  expect(shellWarnings(fragment(body))).toEqual([
    expect.objectContaining({
      severity: "warning",
      scopes: ["fragment"],
      path,
      source: { file, layer: "canonical", path },
      line,
      column,
    }),
  ]);
});

test.each([
  ["host expression", '    environment:\n      DB_HOST: "{{ env.DB_HOST }}"'],
  ["mixed text", '    environment:\n      GREETING: "hi $HOME"'],
  ["escaped parameter", '    environment:\n      DB_HOST: "$${DB_HOST}"'],
  ["trailing newline", '    environment:\n      DB_HOST: "$DB_HOST\\n"'],
  ["invalid identifier", '    environment:\n      DB_HOST: "$9HOST"'],
  ["list entry without equals", "    environment:\n      - $HOME"],
  ["list entry with another equals", "    environment:\n      - A=$B=C"],
  ["command", "    command: echo $HOME"],
  ["command argv", "    command: [echo, $HOME]"],
  ["shell inside argv", '    command: ["sh", "-c", "$SCRIPT"]'],
  ["dotenv reader input", "    dotenv:\n      values:\n        APP_URL: $APP_URL"],
  ["embedded build argument", "    build:\n      args:\n        TAG: pre-$TAG-post"],
  ["embedded label", "    labels: [team=pre-$TEAM-post]"],
] as const)("ignores a bare parameter Lando or the service reads as intended: %s", (_label, body) => {
  expect(shellWarnings(fragment(body))).toEqual([]);
});

test.each([
  [
    "tooling env",
    "tooling:\n  deploy:\n    cmd: deploy\n    env:\n      TOKEN: $TOKEN",
    ["tooling", "deploy", "env", "TOKEN"],
    "{{ env.TOKEN }}",
  ],
  [
    "event step env",
    "events:\n  post-start:\n    - cmd: deploy\n      env:\n        TOKEN: $TOKEN",
    ["events", "post-start", 0, "env", "TOKEN"],
    "{{ env.TOKEN }}",
  ],
  [
    "service label",
    "services:\n  web:\n    type: compose\n    image: alpine\n    labels:\n      team: $TEAM",
    ["services", "web", "labels", "team"],
    "{{ env.TEAM }}",
  ],
  [
    "build argument",
    "services:\n  web:\n    type: compose\n    build:\n      args:\n        - NODE=$NODE",
    ["services", "web", "build", "args", 0],
    "NODE={{ env.NODE }}",
  ],
  [
    "label assignment",
    "services:\n  web:\n    type: compose\n    image: alpine\n    labels: [org.example.team=$TEAM]",
    ["services", "web", "labels", 0],
    "org.example.team={{ env.TEAM }}",
  ],
  [
    "build argument map",
    "services:\n  web:\n    type: compose\n    build:\n      args:\n        TAG: $TAG",
    ["services", "web", "build", "args", "TAG"],
    "{{ env.TAG }}",
  ],
  [
    "tooling default env key named creds",
    "toolingDefaults:\n  env:\n    creds: $DEMO",
    ["toolingDefaults", "env", "creds"],
    "{{ env.DEMO }}",
  ],
] as const)("warns on a whole bare parameter in a %s value", (_label, body, path, rewrite) => {
  expect(shellWarnings(document(`name: demo\n${body}\n`))).toEqual([
    expect.objectContaining({
      path,
      severity: "warning",
      message: expect.stringContaining("is literal text here"),
      suggestion: `If you meant your host's value, write "${rewrite}".`,
    }),
  ]);
});

test("leaves tooling argv to the invoked program", () => {
  expect(shellWarnings(document("name: demo\ntooling:\n  show:\n    cmd: [echo, $HOME]\n"))).toEqual([]);
});

test.each([
  [
    "working directory",
    "    image: alpine\n    working_dir: $APP_DIR",
    ["working_dir"],
    '"{{ env.APP_DIR }}"',
    "your host's value",
  ],
  [
    "bind mount",
    "    image: alpine\n    volumes:\n      - $PWD/data:/data",
    ["volumes", 0],
    '"./data:/data"',
    "a path in your app directory",
  ],
  [
    "long-form mount source",
    "    image: alpine\n    volumes:\n      - type: bind\n        source: $HOME/.ssh\n        target: /root/.ssh",
    ["volumes", 0, "source"],
    '"{{ env.HOME }}/.ssh"',
    "your host's value",
  ],
  [
    "env file",
    "    image: alpine\n    env_file: $PWD/.env",
    ["env_file"],
    '"./.env"',
    "a path in your app directory",
  ],
  [
    "path beside the app directory",
    "    image: alpine\n    env_file: $PWD-shared/.env",
    ["env_file"],
    '"{{ env.PWD }}-shared/.env"',
    "your host's value",
  ],
] as const)("warns on a bare parameter in a service %s", (_label, body, field, rewrite, reads) => {
  expect(shellWarnings(service(body))).toEqual([
    expect.objectContaining({
      path: ["services", "web", ...field],
      severity: "warning",
      suggestion: `If you meant ${reads}, write ${rewrite}.`,
    }),
  ]);
});

test.each([
  ["Compose's $$ escape", '    image: "node:$$$TAG"', ["image"]],
  ["a brace", '    image: alpine\n    env_file: "data/{$NAME.env"', ["env_file"]],
] as const)("names a parameter after %s without a repair that joins another token", (_label, body, field) => {
  // Given
  const source = service(body);
  // When
  const warnings = shellWarnings(source);
  // Then
  expect(warnings).toEqual([expect.objectContaining({ path: ["services", "web", ...field] })]);
  expect(warnings[0]?.suggestion).toBeUndefined();
});

test("reads $PWD from the host in a short-form volume that names only a container path", () => {
  expect(shellWarnings(service("    image: alpine\n    volumes:\n      - $PWD"))).toEqual([
    expect.objectContaining({
      path: ["services", "web", "volumes", 0],
      suggestion: `If you meant your host's value, write "{{ env.PWD }}".`,
    }),
  ]);
});

test.each([
  ["bind", '"./data"', "a path in your app directory"],
  ["volume", '"{{ env.PWD }}/data"', "your host's value"],
] as const)("reads a leading $PWD as the app directory only in a %s mount source", (type, rewrite, reads) => {
  // Given
  const source = service(
    `    image: alpine\n    volumes:\n      - type: ${type}\n        source: $PWD/data\n        target: /data`,
  );
  // When
  const warnings = shellWarnings(source);
  // Then
  expect(warnings).toEqual([
    expect.objectContaining({
      path: ["services", "web", "volumes", 0, "source"],
      suggestion: `If you meant ${reads}, write ${rewrite}.`,
    }),
  ]);
});

test("names every bare parameter in one value once", () => {
  expect(shellWarnings(service('    image: alpine\n    working_dir: "/$ROOT/app/$SUB/$SUB"'))).toEqual([
    expect.objectContaining({
      message: "`$ROOT` and `$SUB` are literal text here. Lando does not expand them.",
    }),
  ]);
});

test.each([
  ["image tag", "    image: node:$NODE_VERSION", ["image"], "$NODE_VERSION", '"node:{{ env.NODE_VERSION }}"'],
  [
    "multi-parameter image",
    '    image: "$REGISTRY/app:$TAG-$TAG"',
    ["image"],
    "$REGISTRY and $TAG",
    '"{{ env.REGISTRY }}/app:{{ env.TAG }}-{{ env.TAG }}"',
  ],
  [
    "HTTP probe URL",
    "    healthcheck:\n      kind: http\n      url: $PROBE",
    ["healthcheck", "url"],
    "$PROBE",
    '"{{ env.PROBE }}"',
  ],
  ["published port", '    ports:\n      - "$PORT:80"', ["ports", 0], "$PORT", '"{{ env.PORT }}:80"'],
  ["user", '    user: "$UID:$GID"', ["user"], "$UID and $GID", '"{{ env.UID }}:{{ env.GID }}"'],
] as const)(
  "leaves a %s the decode refuses to its own finding, with the host-value repair",
  (_label, body, field, names, rewrite) => {
    // Given
    const source = service(field[0] === "image" ? body : `    image: alpine\n${body}`);
    const path = ["services", "web", ...field].join(".");
    // When
    const issues = fragmentIssues(source).issues.filter((issue) => issue.path.join(".") === path);
    // Then
    expect(issues).toEqual([
      expect.objectContaining({
        severity: "error",
        suggestion: `Lando reads ${names} as literal text. Write ${rewrite} to read the host value.`,
      }),
    ]);
  },
);

test.each([
  ["image expression", '    image: "node:{{ env.NODE_VERSION }}"'],
  ["Compose escape", '    image: "node:$$NODE_VERSION"'],
  ["positional regex group", '    image: alpine\n    labels:\n      rewrite: "/$1"'],
  ["Actions expression span", '    image: alpine\n    labels:\n      workflow: "${{ github.sha }}-$TAG"'],
  ["long-form env file path", "    image: alpine\n    env_file:\n      - path: $PWD/.env"],
  [
    "htpasswd hash in a label",
    '    image: alpine\n    labels:\n      - "traefik.http.middlewares.auth.basicauth.users=admin:$apr1$salt$hash"',
  ],
  [
    "mount content",
    '    image: alpine\n    mounts:\n      - target: /etc/nginx/x.conf\n        content: "return 301 $scheme://$host"',
  ],
  ["embedded environment text", '    image: alpine\n    environment:\n      HASH: "user:$apr1$salt"'],
  ["database password", "    image: alpine\n    creds:\n      password: $DB_PASSWORD"],
] as const)("ignores a bare parameter that may be meant literally: %s", (_label, body) => {
  expect(shellWarnings(service(body))).toEqual([]);
});

test.each([
  ["Compose", { include: { kind: "compose", location: "app" } }],
  ["user include", { include: { kind: "landofile", location: "user" } }],
  ["remote include", { include: { kind: "landofile", location: "remote" } }],
  ["TypeScript", { form: "typescript" }],
  ["template-directed YAML", { content: "template: test\n" }],
] as const)("does not scan a %s source", (_label, metadata) => {
  const source = fragment("    environment:\n      DB_HOST: $DB_HOST");
  expect(shellWarnings({ ...source, ...metadata })).toEqual([]);
});
