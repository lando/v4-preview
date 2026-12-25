import { expect, test } from "bun:test";
import {
  emitLandofileYaml,
  legacyLandofileLayout,
  parseLandofile,
  parseLegacyLandofile,
  readLandofileLayout,
} from "@lando/sdk/landofile";
import type { LandofileLayoutEntry } from "@lando/sdk/schema";
import { Effect } from "effect";
import { Parser } from "yaml";

const legacyLayout = (content: string) =>
  legacyLandofileLayout(
    content,
    Effect.runSync(parseLegacyLandofile({ mode: "legacy", file: ".lando.yml", content })),
  );

/** `path place: comment`, without blank lines. */
const placements = (layout: readonly LandofileLayoutEntry[]) =>
  layout.flatMap(({ path, above = [], inline, below = [] }) =>
    [
      ...above.map((line) => ["above", line]),
      ...(inline === undefined ? [] : [["inline", inline]]),
      ...below.map((line) => ["below", line]),
    ]
      .filter(([, line]) => line !== "")
      .map(([place, line]) => `${path.join(".") || "document"} ${place}: ${line}`),
  );

const lando4File = `# yaml-language-server: $schema=https://lando.github.io/v4-preview/schemas/landofile.schema.json
# Orchard shop
# Ask Robin first

# The app
name: orchard # short name
zeta: "#1 # not a comment"

services: # everything we run
  web:
    # pinned
    type: php:8.3 # not 8.4

    environment: !override # replaces the base
      ZED: "1"
      # local
      ALPHA: "2"
      # BETA: "3"
    volumes: [a, b] # short
    old: !reset # gone in base
    # web is done
  # cache:
  #   type: redis
tooling:
  build:
    cmd: | # careful
      echo "# not a comment"

      echo done

    # then the steps
    cmds:
      # first
      - one # why one
      - |-
        two
        # still text
      # with a service
      - cmd: three # third
        # where
        service: web
      # - four

# The end
`;

test("a commented Lando 4 file is written back byte for byte", () => {
  const value = Effect.runSync(parseLandofile({ file: ".lando.yml", content: lando4File, cwd: "/app" }));
  const layout = readLandofileLayout(lando4File);
  expect(
    emitLandofileYaml(value, {
      sortKeys: true,
      compactLists: true,
      blockText: true,
      leadingCommentBlock: "editor-schema",
      layout,
    }),
  ).toBe(lando4File);
  expect(placements(layout)).toEqual([
    "document above: # Orchard shop",
    "document above: # Ask Robin first",
    "document below: # The end",
    "name above: # The app",
    "name inline: # short name",
    "services inline: # everything we run",
    "services below: # cache:",
    "services below: #   type: redis",
    "services.web below: # web is done",
    "services.web.type above: # pinned",
    "services.web.type inline: # not 8.4",
    "services.web.environment inline: # replaces the base",
    'services.web.environment below: # BETA: "3"',
    "services.web.environment.ALPHA above: # local",
    "services.web.volumes inline: # short",
    "services.web.old inline: # gone in base",
    "tooling.build.cmd inline: # careful",
    "tooling.build.cmds above: # then the steps",
    "tooling.build.cmds below: # - four",
    "tooling.build.cmds.0 above: # first",
    "tooling.build.cmds.0 inline: # why one",
    "tooling.build.cmds.2 above: # with a service",
    "tooling.build.cmds.2.cmd inline: # third",
    "tooling.build.cmds.2.service above: # where",
  ]);
});

test("a second write changes nothing when the first setting had a blank line above it", () => {
  const write = (value: Record<string, unknown>, layout: LandofileLayoutEntry[]) =>
    emitLandofileYaml(value, { leadingCommentBlock: "editor-schema", layout });
  const first = write({ name: "demo" }, [{ path: [] }, { path: ["name"], above: [""] }]);
  expect(write({ name: "demo" }, readLandofileLayout(first))).toBe(first);
});

test("a comment directly after a key's colon is kept", () => {
  expect(placements(readLandofileLayout("services:# all of them\n  web:\n    type: php\n"))).toEqual([
    "services inline: # all of them",
  ]);
});

test("Lando 3 spellings attach each comment to the setting it describes", () => {
  const content = `# About the first key
name: demo

x-base: &base
  type: php
services:
  web:
    # from the base
    <<: *base # shared
    # version
    via: nginx
  db:
    type: mysql
    # nothing follows
    <<: *base
  # after both
  cache:
    build:
    - one
    # beside the dash
    - &two two # anchored
    -
      # under a dash
      run: three
    - # beside a bare dash
      run: four
    - --five # a flag
    - six # after a flag
    ports: [
      '80', # web
      # secure
      '443'
    ] # published
    volumes: [
      # - ./all-commented-out
    ]
    script: >+ # folded
      kept

    tail: |

      text # inside


# last
excludes: [a, b] # both
`;
  const layout = legacyLayout(content);
  expect(legacyLayout(content.replaceAll("\n", "\r\n"))).toEqual(layout);
  expect(placements(layout)).toEqual([
    "name above: # About the first key",
    "services.web.via above: # from the base",
    "services.web.via above: # shared",
    "services.web.via above: # version",
    "services.db below: # nothing follows",
    "services.cache above: # after both",
    "services.cache.build.1 above: # beside the dash",
    "services.cache.build.1 inline: # anchored",
    "services.cache.build.2 above: # under a dash",
    "services.cache.build.3 inline: # beside a bare dash",
    "services.cache.build.4 inline: # a flag",
    "services.cache.build.5 inline: # after a flag",
    "services.cache.ports inline: # published",
    "services.cache.ports.0 inline: # web",
    "services.cache.ports.1 above: # secure",
    "services.cache.volumes below: # - ./all-commented-out",
    "services.cache.script inline: # folded",
    "excludes above: # last",
    "excludes inline: # both",
  ]);
  // One blank line, from the two that `|` discards; the blank line inside `>+` is text.
  expect(layout.find(({ path }) => path.join(".") === "excludes")?.above).toEqual(["", "# last"]);
  expect(layout.find(({ path }) => path.at(-1) === "tail")).toEqual({ path: ["services", "cache", "tail"] });
});

test.each([
  ["ports: [\n      '80'\n    ] # last", "ports"],
  ["ports: [ [\n      '80'\n    ], [\n      '81'\n    ] ] # last", "ports"],
  ['note: "one\n      two" # last', "note"],
])("a comment on the line that ends a whole section stays on the setting: %j", (setting, key) => {
  expect(placements(legacyLayout(`services:\n  web:\n    ${setting}\nname: demo\n`))).toEqual([
    `services.web.${key} inline: # last`,
  ]);
});

test("finds exactly the comments a YAML lexer finds in the Lando 3 kitchen sink", async () => {
  const content = await Bun.file(`${import.meta.dir}/../fixtures/lando3/kitchen-sink.lando.yml`).text();
  const expected: string[] = [];
  const collect = (token: unknown): void => {
    if (typeof token !== "object" || token === null) return;
    if ("type" in token && token.type === "comment" && "source" in token)
      expected.push(String(token.source).trimEnd());
    for (const child of Object.values(token)) collect(child);
  };
  for (const token of new Parser().parse(content)) collect(token);
  expect(expected.length).toBeGreaterThan(20);
  expect(
    placements(legacyLayout(content))
      .map((line) => line.slice(line.indexOf(": #") + 2))
      .sort(),
  ).toEqual(expected.sort());
});
