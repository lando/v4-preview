// Target encoded filters whose invalid inputs used to pass structural checks.
function service(line: string) {
  return `name: demo\nservices:\n  app:\n    ${line}\n`;
}

const recipe = (version: string, id: string, services: string) => `recipe:
  id: demo
  version: ${version}
  options: {}
  services: ${services}
  producer:
    sourceKind: bundled
    packageName: demo
    recipeId: ${id}
    manifestVersion: ${version}
    contentDigest: sha256:${"0".repeat(64)}
`;

export const refinementCases: string[] = [
  "lando: '>=4.1 <5'",
  "lando: 'not a range'",
  recipe("1.0.0-beta+test", "demo", "{a: web, b: db}"),
  recipe("01.0.0", "demo", "{}"),
  recipe("1.0.0", "other", "{}"),
  recipe("1.0.0", "demo", "{a: web, b: web}"),
  ...[
    "image: ghcr.io/org/project:Dev_1",
    "image: Uppercase/app",
    "image: 'registry.example:4000/app@sha256:deadbeef'",
    "image: 'app__base:test'",
    "sqlite: {path: ../data}",
    "sqlite: {path: ./var/db.sqlite}",
    "dotenv: {file: '/outside', values: {A: b}}",
    "dotenv: {seed: './c:/test', values: {A: b}}",
    "appMount: {target: /app, excludes: ['!keep']}",
    "appMount: {target: /app, includes: ['!keep']}",
    "pull_policy: every_2w10h",
    "pull_policy: every_2z",
    "ulimits: {nofile: '2.5'}",
    "deploy: {resources: {limits: {pids: '9007199254740992'}}}",
    "deploy: {resources: {reservations: {devices: [{capabilities: [gpu], count: no}]}}}",
    "deploy: {resources: {reservations: {devices: [{capabilities: [gpu], count: ALL}]}}}",
    "healthcheck: {kind: http, url: 'not-an-http-url'}",
    "healthcheck: {kind: http, url: 'https://[::1]/ready'}",
    "environment: {REF: {_tag: SecretRef, reference: 'test://one/../two'}}",
    "environment: {REF: {_tag: SecretRef, reference: 'test://one/two'}}",
    "build: {artifact: {run: test, sources: [{git: 'https://example.test/repo', path: /srv/app}]}}",
    "build: {artifact: {run: test, sources: [{git: '../repo', path: /srv/app}]}}",
    "build: {artifact: {run: test, sources: [{git: 'https://example.test/repo', path: /srv/../app}]}}",
    "build: {artifact: {run: test, sources: [{git: 'https://synthetic@example.test/repo', path: /srv/app}]}}",
    "build: {artifact: {run: test, sources: [{git: 'ssh://example.test/repo?ref=1', path: /srv/app}]}}",
  ].map(service),
];
