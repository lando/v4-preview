// Full layers exercising the path refusals from sdk/test/landofile/layer-decode.test.ts
// and landofile/test/schedule-layers.test.ts. The SDK supplies the expected verdicts.
const service = (body: string) => `services:\n  web.app:\n    ${body.replaceAll("\n", "\n    ")}\n`;

export const directiveCases: string[] = [
  "servcies: !reset\n",
  "x-info:\n  nested: !override false\n",
  "x-info:\n  - nested: !reset\n",
  "includes:\n  - source: ./tasks.yml\n    kind: tooling\n    vars:\n      FOO: !override test\n",
  "includes:\n  - source: ./tasks.yml\n    kind: tooling\n    path: !reset\n",
  "includes:\n  - source: ./tasks.yml\n    kind: compose\n    vars:\n      FOO: !reset\n",
  service("working_dir: !override /app\nenv_file: !override [.env]\ndepends_on: !reset"),
  service("environment: !override [FOO=bar]\ndepends_on: !override [db]"),
  service("routes:\n  - hostname: web.test\n    filters: !override []"),
  service("routes:\n  - hostname: !override web.test"),
  service("routes:\n  - hostname: web.test\n    scheme: !reset"),
  service("routes:\n  - hostname: web.test\n    pathPrefix: !reset"),
  service("routes:\n  - hostname: web.test\n    filters:\n      - kind: stripPrefix\n        prefix: !reset"),
  service(
    "routes:\n  - hostname: web.test\n    filters:\n      - kind: redirect\n        name: !override foo\n        to: /",
  ),
  service("routes:\n  - hostname: web.test\n    filters:\n      - kind: !override redirect\n        to: /"),
  service("envFile: !reset"),
  service("dependsOn: !reset"),
  service("workingDirectory: !reset"),
  service("depends_on:\n  db:\n    condition: !reset"),
  service("endpoints:\n  - kind: internal\n    name: !override ui\n    protocol: http\n    port: 80"),
  service("endpoints:\n  - kind: internal\n    name: ui\n    protocol: http\n    port: !reset"),
  service("ports:\n  - name: !reset\n    target: 80"),
  service("ports:\n  - name: web\n    target: 80\n    published: !override 8080"),
  service("logs:\n  - id: !reset\n    path: /var/log/web"),
  service("logs:\n  - path: !override /var/log/web"),
  service("schedule:\n  - name: !reset\n    every: '@daily'\n    run: echo ok"),
  service("schedule:\n  - name: report\n    every: '@daily'\n    run: echo ok\n    user: !reset"),
  service("volumes:\n  - type: bind\n    source: ./data\n    target: !override /data"),
  service("something.unknown: !override 1"),
  service(
    "routes:\n  - hostname: web.test\n    filters:\n      - kind: redirect\n        to: /\n        prefix: !reset",
  ),
  service("endpoints:\n  - kind: internal\n    protocol: unix\n    socketPath: /sock\n    port: !reset"),
];
