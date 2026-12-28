import { expect, test } from "bun:test";
import type { ConfigTranslateOutput } from "@lando/sdk/schema";
import { Effect } from "effect";
import { withSourceLayouts } from "../src/output-layout.ts";
import { document, documentSet } from "./fixtures/fake-decomposers.ts";
import { testTranslator } from "./fixtures/test-ports.ts";

const layoutOf = async (files: Readonly<Record<string, string>>, layer: string) => {
  const input = documentSet(Object.entries(files).map(([path, text]) => document(path, text)));
  const { outputs } = await Effect.runPromise(testTranslator.translate(input));
  const output = outputs.find(({ targetLayer }) => targetLayer === layer);
  if (output === undefined) throw new Error(`Expected a ${layer} output.`);
  const layout = output.layout ?? [];
  return {
    fragment: output.fragment,
    comments: layout
      .filter(({ above, inline, below }) => above || inline || below)
      .map(({ path, ...notes }) => [path.join("."), notes] as const),
    keys: layout.slice(layout.findIndex(({ path }) => path.length === 0)).map(({ path }) => path.join(".")),
  };
};

test("comments follow their settings to where conversion puts them", async () => {
  const { fragment, comments, keys } = await layoutOf(
    {
      ".lando.yml": `# Shop

services:
  # the site
  web:
    type: php:8.3
    # leaves with the dropped key
    bogus: true

    # one level up
    overrides:
      environment:

        # only here
        MODE: dev # for now
    # all steps
    build:
      # tools first
      - apt-get update
      - composer install # then vendor
      # - npm ci
# defaults
env_file:
  # shared
  - .env
`,
    },
    "canonical",
  );
  expect(fragment).toMatchObject({
    serviceDefaults: { env_file: [".env"] },
    services: { web: { environment: { MODE: "dev" }, build: {} } },
  });
  expect(comments).toEqual([
    ["services.web.build.prepare.0.run", { above: ["# tools first"] }],
    ["services.web.build.prepare.1.run", { inline: "# then vendor" }],
    ["serviceDefaults.env_file", { above: ["# defaults"] }],
    ["", { above: ["# Shop", ""] }],
    ["services.web", { above: ["# the site", "# one level up"] }],
    ["services.web.environment.MODE", { above: ["", "# only here"], inline: "# for now" }],
    ["services.web.build", { above: ["# all steps"], below: ["# - npm ci"] }],
    ["serviceDefaults.env_file.0", { above: ["# shared"] }],
  ]);
  expect(keys).toEqual([
    "",
    "services",
    "services.web",
    "services.web.type",
    "services.web.environment",
    "services.web.environment.MODE",
    "services.web.build",
    "serviceDefaults.env_file.0",
  ]);
});

test("rewritten routes, flags and excludes keep their comments", async () => {
  const { comments } = await layoutOf(
    {
      ".lando.yml": `name: shop
# not in the container
excludes:
  # huge
  - vendor
  - /dist # built here
proxy:
  web:
    # public
    - shop.lndo.site
    - admin.shop.lndo.site:8080 # staff
services:
  web:
    type: php:8.3
  web-proxy:
    type: compose
    services:
      # pinned
      image: nginx:1.27
      command: nginx
events:
  post-start:
    # once
    - web: composer install

    - web: ./warm.sh # slow
tooling:
  deploy:
    service: web
    cmd: ./deploy.sh
    # asked every time
    options:
      # where to
      target:
        describe: Target # shown in help
        # short form
        alias: [t]
`,
    },
    "canonical",
  );
  expect(Object.fromEntries(comments)).toEqual({
    "services.web.appMount.excludes": { above: ["# not in the container"] },
    "services.web.appMount.excludes.0": { above: ["# huge"] },
    "services.web.appMount.excludes.1": { inline: "# built here" },
    "services.web.routes.0": { above: ["# public"] },
    "services.web.routes.1": { inline: "# staff" },
    "services.web-proxy.image": { above: ["# pinned"] },
    "events.post-start.0": { above: ["# once"] },
    "events.post-start.1": { above: [""], inline: "# slow" },
    "tooling.deploy.flags": { above: ["# asked every time"] },
    "tooling.deploy.flags.target": { above: ["# where to", "# shown in help"] },
    "tooling.deploy.flags.target.alias": { above: ["# short form"] },
  });
});

test("a comment on an item that conversion leaves out goes to the list that held it", () => {
  const { documents } = documentSet([
    document(
      ".lando.yml",
      `excludes:
  - vendor
  - left-out # exclude
env_file:
  - .env
  - left-out # file
services:
  web:
    overrides:
      cap_add:
        - left-out # capability
        - NET_ADMIN
`,
    ),
  ]);
  const output: ConfigTranslateOutput = {
    targetLayer: "canonical",
    fragment: {
      serviceDefaults: { env_file: [".env"] },
      services: { web: { appMount: { excludes: ["vendor"] }, cap_add: ["NET_ADMIN"] } },
    },
    sourceIds: documents.map(({ sourceId }) => sourceId),
  };
  const layout = withSourceLayouts([output], documents, [])[0]?.layout ?? [];
  expect(layout.filter(({ above }) => above).map(({ path, above }) => [path.join("."), above])).toEqual([
    ["services.web.appMount.excludes", ["# exclude"]],
    ["serviceDefaults.env_file", ["# file"]],
    ["services.web.cap_add", ["# capability"]],
  ]);
});

test("a comment stays on its item when a lower layer moves the item down the list", async () => {
  const { fragment, comments } = await layoutOf(
    {
      ".lando.dist.yml": "name: shop\nexcludes: [a]\nservices:\n  web:\n    type: php:8.3\n",
      ".lando.yml": `excludes:
  - b # ours
  - a # theirs
proxy:
  web:
    - hostname: shop.lndo.site # public
      port: 80 # plain
`,
    },
    "canonical",
  );
  expect(fragment).toMatchObject({ services: { web: { appMount: { excludes: ["a", "b"] } } } });
  expect(Object.fromEntries(comments)).toEqual({
    "services.web.appMount.excludes.0": { inline: "# theirs" },
    "services.web.appMount.excludes.1": { inline: "# ours" },
    "services.web.routes.0": { above: ["# plain"] },
    "services.web.routes.0.hostname": { inline: "# public" },
  });
});

test("a comment stays on a setting that has another name now, with its blank line", async () => {
  const { comments } = await layoutOf(
    {
      ".lando.yml": `name: shop
services:
  web:
    type: php:8.3

    # the files
    config:
      # memory
      php: php.ini
      # the site
      vhosts: site.conf

    # secure
    ssl: true
    # is it up
    healthcheck: curl localhost
  database:
    type: mysql:8.0
    # tuning
    config:
      # buffers
      database: my.cnf
# not the vendor folder
excludes: [vendor]
`,
    },
    "canonical",
  );
  expect(Object.fromEntries(comments)).toEqual({
    "services.web.configFiles": { above: ["", "# the files"] },
    "services.web.configFiles.php": { above: ["# memory"] },
    "services.web.mounts.0": { above: ["# the site"] },
    "services.web.tls": { above: ["", "# secure"] },
    "services.web.readiness": { above: ["# is it up"] },
    "services.database.configFiles": { above: ["# tuning"] },
    "services.database.configFiles.server": { above: ["# buffers"] },
    "services.web.appMount.excludes": { above: ["# not the vendor folder"] },
  });
});

test("comments from the recipe file join the dist output", async () => {
  const { comments } = await layoutOf(
    {
      ".lando.dist.yml": "name: shop\n# from dist\nservices:\n  cache:\n    type: redis:7\n",
      ".lando.recipe.yml":
        "# from recipe\nservices:\n  cache:\n    # not a number\n    portforward: true # any\n",
      ".lando.yml": "# elsewhere\nname: shop\n",
    },
    "dist",
  );
  expect(comments).toEqual([
    ["services", { above: ["# from dist", "# from recipe"] }],
    ["services.cache.ports", { above: ["# not a number"], inline: "# any" }],
  ]);
});

test("lays out a near-limit file of comments and moved steps without a multi-second stall", () => {
  const numbers = Array.from({ length: 9_000 }, (_, index) => index);
  const steps = numbers.map((index) => `      # before ${index}\n      - echo ${index} # after ${index}\n`);
  const tasks = numbers.map(
    (index) => `  task${index}:\n    cmd: ls\n\n   # inside ${index}\n  # beside ${index}\n`,
  );
  const content = `services:\n  web:\n    build:\n${steps.join("")}tooling:\n${tasks.join("")}`;
  const prepare = numbers.map((index) => ({ run: `echo ${index}` }));
  const tooling = Object.fromEntries(numbers.map((index) => [`task${index}`, { cmd: "ls" }]));
  const { documents } = documentSet([document(".lando.yml", content)]);
  const output: ConfigTranslateOutput = {
    targetLayer: "canonical",
    fragment: { services: { web: { build: { prepare } } }, tooling },
    sourceIds: documents.map(({ sourceId }) => sourceId),
  };

  const start = performance.now();
  const layout = withSourceLayouts([output], documents, [])[0]?.layout ?? [];
  const elapsed = performance.now() - start;

  expect(elapsed).toBeLessThan(1_500);
  expect(layout.filter(({ path }) => path.at(-1) === "run")).toEqual(
    numbers.map((index) => ({
      path: ["services", "web", "build", "prepare", index, "run"],
      above: [`# before ${index}`],
      inline: `# after ${index}`,
    })),
  );
  expect(layout.filter(({ path }) => path[0] === "tooling" && path.length === 2)).toEqual(
    numbers.map((index) => ({
      path: ["tooling", `task${index}`],
      ...(index === 0 ? {} : { above: [`# beside ${index - 1}`] }),
      below: ["", `# inside ${index}`],
    })),
  );
}, 30_000);

test("a route keeps its own comment when another one to its address goes", async () => {
  const { fragment, comments } = await layoutOf(
    {
      ".lando.yml": `name: shop
services:
  web:
    type: php:8.3
proxy:
  web:
    # the old admin port
    - shop.lndo.site:4000
    # the shop itself
    - shop.lndo.site:3000
`,
    },
    "canonical",
  );
  expect(fragment).toMatchObject({
    services: { web: { routes: [{ hostname: "shop.lndo.site", endpoint: 3000 }] } },
  });
  expect(comments).toEqual([["services.web.routes.0", { above: ["# the shop itself"] }]]);
});

test("comments stay with the secrets and configs a Compose block reads", async () => {
  const { fragment, comments } = await layoutOf(
    {
      ".lando.yml": `services:
  web:
    type: compose
    services:
      image: nginx
      command: nginx
      # who reads it
      secrets:
        - token # shared
      configs:
        # the vhost
        - source: vhost
          target: /etc/nginx/conf.d/default.conf
      build:
        context: ./php
        # private packages
        secrets:
          - token
`,
    },
    "canonical",
  );
  expect(fragment).toMatchObject({
    services: {
      web: {
        secrets: ["token"],
        configs: [{ source: "vhost", target: "/etc/nginx/conf.d/default.conf" }],
        build: { context: "./php", secrets: ["token"] },
      },
    },
  });
  expect(comments).toEqual([
    ["services.web.secrets", { above: ["# who reads it"] }],
    ["services.web.secrets.0", { inline: "# shared" }],
    ["services.web.configs.0", { above: ["# the vhost"] }],
    ["services.web.build.secrets", { above: ["# private packages"] }],
  ]);
});
