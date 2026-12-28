// All strings pass through the SDK's actual YAML parser and layer decoder.
// No URL, path or Git locator is resolved.
import { cronCases } from "./cron-cases.ts";
import { rangeCases } from "./range-cases.ts";

type Decision = "accept" | "reject" | "unknown";
type Case = [string, Decision];

const gitCases: Case[] = [
  ["example.test:", "accept"],
  ["git@example.test:", "accept"],
  ["ssh://example.test", "accept"],
  ["git://example.test", "accept"],
  ["git://example.test/", "accept"],
  ["ssh://example.test/%", "accept"],
  ["git://example.test/%ZZ", "accept"],
  ["file:///srv/%ZZ", "unknown"],
  ["ssh://@example.test/repo", "unknown"],
  ["@example.test:repo", "unknown"],
  ["ssh://example.test:/repo", "unknown"],
  ["ssh://example.test:", "unknown"],
  ["example.test:repo:", "reject"],
  ["example.test:repo?", "reject"],
  ["example.test:repo#ref", "reject"],
  ["example.test:dir/@tag", "unknown"],
  ["ssh://example.test/repo?", "unknown"],
  ["git://example.test/repo#", "unknown"],
  ["git://example.test/a:b", "accept"],
  ["ssh://example.test/a%2Fb", "accept"],
  ["ssh://example.test/%GG", "accept"],
  ["https://example.test/%", "accept"],
  ["git://example.test?branch", "reject"],
  ["git://example.test/#ref", "reject"],
  ["git://example.test/%2F", "accept"],
  ["https://example.test/repo", "accept"],
  ["https://example.test/repo?x=y", "reject"],
  ["https://synthetic@example.test/repo", "reject"],
  ["https://@example.test/repo", "reject"],
  ["ssh://synthetic@example.test/repo", "accept"],
  ["ssh://synthetic:dummy@example.test/repo", "reject"],
  ["ssh://example.test:22/repo", "accept"],
  ["ssh://example.test/repo#branch", "reject"],
  ["git://example.test/repo", "accept"],
  ["git+ssh://example.test/repo", "accept"],
  ["file:///srv/demo", "accept"],
  ["file:///srv/demo%20app", "unknown"],
  ["ftp://example.test/repo", "reject"],
  ["example.test:repo", "accept"],
  ["synthetic@example.test:path/repo", "accept"],
  ["https:example.test/repo", "reject"],
  ["[::1]:repo", "unknown"],
  ["/srv/repo", "accept"],
  ["/srv/my repo", "accept"],
  ["/srv/repo#suffix", "accept"],
  ["C:/repo", "accept"],
  ["C:repo", "reject"],
  ["C:\\repo", "accept"],
  ["\\\\server\\share", "unknown"],
  ["//host/repo", "reject"],
  ["../repo", "reject"],
  [" /srv/repo", "reject"],
  ["/srv/日本語", "unknown"],
  ["https://xn--demo.example/repo", "unknown"],
];
const urlCases: Case[] = [
  ["https://example.test/ready", "accept"],
  ["https://example.test:65536/ready", "reject"],
  ["https://example.test:65535/ready", "accept"],
  ["http://127.0.0.1:3000/", "accept"],
  ["HTTP://localhost:0/health?check=1#ready", "accept"],
  ["https://[::1]/ready", "accept"],
  ["https://[2001:db8::1]:443/ready", "accept"],
  ["http://example.test/docs", "accept"],
  ["file:///tmp/docs", "reject"],
  ["not-an-http-url", "reject"],
  ["https://example.123/", "unknown"],
  ["http://127.1/", "unknown"],
  ["http://0x7f000001/", "unknown"],
  ["https://xn--invalid-.test/", "unknown"],
  ["https://例子.test/", "unknown"],
  ["https://[::bogus]/", "unknown"],
  ["https://example.test:/", "unknown"],
  ["https://%65xample.test/", "unknown"],
];
const probeCases: Case[] = [
  ...urlCases,
  ["https:example.test", "reject"],
  ["http:///example.test", "reject"],
  ["https://example.test/a b", "reject"],
];
const docsCases: Case[] = [
  ...urlCases,
  ["https:example.test", "unknown"],
  ["http:///example.test", "unknown"],
  ["https://example.test/a b", "accept"],
];

function service(path: string, body: string, decision: Decision) {
  return { content: `services:\n  app:\n    ${body}\n`, path: `services.app.${path}`, decision };
}

export const strictCases = [
  ...rangeCases.map(([value, decision]) => ({
    content: `lando: ${JSON.stringify(value)}\n`,
    path: "lando",
    decision,
  })),
  ...cronCases.map(([value, decision]) =>
    service(
      "schedule[0].every",
      `schedule: [{name: demo, every: ${JSON.stringify(value)}, run: test}]`,
      decision,
    ),
  ),
  ...gitCases.map(([value, decision]) =>
    service(
      "build.artifact.sources[0].git",
      `build: {artifact: {run: test, sources: [{git: ${JSON.stringify(value)}, path: /srv/app}]}}`,
      decision,
    ),
  ),
  ...probeCases.map(([value, decision]) =>
    service("healthcheck.url", `healthcheck: {kind: http, url: ${JSON.stringify(value)}}`, decision),
  ),
  ...docsCases.map(([value, decision]) => ({
    content: `tooling:\n  demo:\n    cmd: test\n    deprecated: {since: '1.0.0', note: old, docsUrl: ${JSON.stringify(value)}}\n`,
    path: "tooling.demo.deprecated.docsUrl",
    decision,
  })),
];
