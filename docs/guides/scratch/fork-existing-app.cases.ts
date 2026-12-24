import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const ROUTER_ENV = {
  LANDO_ROUTER_HTTP_PORT: "18080",
  LANDO_ROUTER_HTTPS_PORT: "18443",
} as const;

/** Serves its owner's name and a random id written once into the app's own volume. */
const landofile = (name: string, owner: string) => `name: ${name}
primary: web
services:
  web:
    type: compose
    image: busybox:1.37
    environment:
      OWNER: ${owner}
    command: sh -c 'test -f /data/index.html || echo "$OWNER $(cat /proc/sys/kernel/random/uuid)" > /data/index.html; exec httpd -f -p 8080 -h /data'
    ports:
      - "8080"
    storage:
      - /data
    routes:
      - web.{{ app.name }}.lndo.site:8080
`;

/** Asks the router on this host for a route URL without relying on the host's DNS. */
const readRoute = (url: string) =>
  Effect.promise(async () => {
    const { host, port, protocol } = new URL(url);
    const response = await fetch(`${protocol}//127.0.0.1:${port}/`, {
      headers: { host },
      tls: { rejectUnauthorized: false },
    });
    return { status: response.status, body: (await response.text()).trim() };
  });

export const cases: readonly GuideCase[] = [
  {
    id: "coexists-with-app-named-like-the-scratch-id",
    reason:
      "A fork and an app named exactly like the scratch id run together with their own names, URLs, and data, and destroying one leaves the other working (#2027)",
    tags: ["scratch", "networking", "dns", "proxy"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const source = join(context.testDir, "source");
        const twin = join(context.testDir, "twin");
        yield* Effect.promise(async () => {
          await mkdir(source, { recursive: true });
          await mkdir(twin, { recursive: true });
          await Bun.write(
            join(source, ".lando.yml"),
            landofile(`twin-${crypto.randomUUID().slice(0, 8)}`, "scratch"),
          );
        });
        const run = Effect.fnUntraced(function* (command: string, cwd: string) {
          const result = yield* context.runCli(command, { cwd, env: ROUTER_ENV });
          expect(result.exitCode, result.stderr || result.stdout).toBe(0);
          return result.stdout.trim();
        });
        const destroyAtEnd = (command: string, cwd: string) =>
          Effect.addFinalizer(() => context.runCli(command, { cwd, env: ROUTER_ENV }).pipe(Effect.orDie));

        const id = yield* run("lando scratch:start --fork --detach --jq .result.handle.id", source);
        yield* destroyAtEnd(`lando scratch:destroy ${id} --yes`, source);
        yield* Effect.promise(() => Bun.write(join(twin, ".lando.yml"), landofile(id, "user")));
        yield* destroyAtEnd("lando destroy --yes --volumes", twin);
        yield* run("lando start --format=json", twin);

        const scratchUrl = yield* run(`lando scratch:info ${id} --jq '.result.routes[0].url'`, source);
        const userUrl = yield* run(
          `lando info --jq '.result.services[] | select(.service == "web") | .routes[0].url'`,
          twin,
        );
        const scratchPage = yield* readRoute(scratchUrl);
        const userPage = yield* readRoute(userUrl);
        expect(scratchPage).toEqual({ status: 200, body: expect.stringMatching(/^scratch /u) });
        expect(userPage).toEqual({ status: 200, body: expect.stringMatching(/^user /u) });

        const fromUser = (host: string) =>
          run(`lando exec web -- wget -qO- http://${host}.internal:8080/`, twin);
        expect(yield* fromUser(`web.${id}`)).toBe(userPage.body);
        expect(yield* fromUser(`web.s--${id}`)).toBe(scratchPage.body);

        yield* run("lando destroy --yes --volumes", twin);
        expect(yield* readRoute(scratchUrl)).toEqual(scratchPage);
        expect((yield* readRoute(userUrl)).status).toBe(404);

        yield* run("lando start --format=json", twin);
        const newUserPage = yield* readRoute(userUrl);
        expect(newUserPage).toEqual({ status: 200, body: expect.stringMatching(/^user /u) });
        expect(newUserPage.body).not.toBe(userPage.body);

        yield* run(`lando scratch:destroy ${id} --yes`, source);
        yield* run("lando restart --format=json", twin);
        expect(yield* readRoute(userUrl)).toEqual(newUserPage);
        expect((yield* readRoute(scratchUrl)).status).toBe(404);
      }),
  },
];
