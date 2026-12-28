// Inert authored strings. "valid" describes the SDK result, independent of
// whether native strict decoding can conclusively handle that input.
function service(field: string, body: string, valid: boolean) {
  return { content: `services:\n  app:\n    ${body}\n`, path: `services.app.${field}`, valid };
}

function cron(every: string, valid: boolean) {
  return service("schedule[0].every", `schedule: [{name: demo, every: '${every}', run: test}]`, valid);
}

function git(locator: string, valid: boolean) {
  return service(
    "build.artifact.sources[0].git",
    `build: {artifact: {run: test, sources: [{git: '${locator}', path: /srv/app}]}}`,
    valid,
  );
}

function probe(url: string, valid: boolean) {
  return service("healthcheck.url", `healthcheck: {kind: http, url: '${url}'}`, valid);
}

function docs(url: string, valid: boolean) {
  return {
    content: `tooling:\n  demo:\n    cmd: test\n    deprecated: {since: '1.0.0', note: old, docsUrl: '${url}'}\n`,
    path: "tooling.demo.deprecated.docsUrl",
    valid,
  };
}

export const strictCases: { content: string; valid: boolean; path: string }[] = [
  cron("*/15 * * * *", true),
  cron("99 * * * *", false),
  cron("a b c d e", false),
  cron("0 9 * * MON-FRI", true),
  git("https://example.test/repo", true),
  git("https://example.test/repo?x=y", false),
  git("https://synthetic@example.test/repo", false),
  git("ssh://synthetic@example.test/repo", true),
  git("ssh://synthetic:dummy@example.test/repo", false),
  git("/srv/repo", true),
  git("../repo", false),
  probe("https://example.test/ready", true),
  probe("https://example.test:65536/ready", false),
  docs("http://example.test/docs", true),
  docs("file:///tmp/docs", false),
  { content: "lando: '>=4.1 <5'\n", path: "lando", valid: true },
  { content: "lando: 'not a range'\n", path: "lando", valid: false },
];
