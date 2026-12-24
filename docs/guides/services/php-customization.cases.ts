import { expect } from "bun:test";
import { rename, utimes } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const publishedHttp = `    endpoints:
      - kind: published
        protocol: http
        port: 80
        publication:
          bindAddress: 127.0.0.1
`;

export const cases: readonly GuideCase[] = [
  {
    id: "php-baseline-live",
    reason:
      "Stock Apache and nginx with FPM run with the baseline limits and serve a host edit on the first request after a cached version (#3987)",
    tags: ["php", "opcache"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const run = Effect.fnUntraced(function* (command: string) {
          const result = yield* context.runCli(command);
          expect(result.exitCode, result.stderr || result.stdout).toBe(0);
          return result.stdout.trim();
        });
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: php-baseline-live
primary: apache
services:
  apache:
    type: php:8.4
    via: apache
${publishedHttp}  php:
    type: php:8.4
    via: fpm
  nginx:
    type: nginx
    backend: php
${publishedHttp}`,
          ),
        );
        yield* Effect.addFinalizer(() => run("lando destroy --yes --volumes").pipe(Effect.orDie));
        yield* run("lando start --format=json");

        for (const service of ["apache", "nginx"] as const) {
          const port = yield* run(
            `lando info --jq '.result.services[] | select(.service == "${service}") | .connections[] | select(.scope == "host" and .binding == "assigned" and .endpoint.port == 80) | .port'`,
          );
          expect(port, `${service} must have an assigned HTTP port`).toMatch(/^\d+$/u);
          const script = join(context.testDir, `${service}-edit.php`);
          const url = `http://127.0.0.1:${port}/${service}-edit.php`;
          yield* Effect.promise(async () => {
            await Bun.write(
              join(context.testDir, `${service}-limits.php`),
              "<?php echo implode(' ', array_map('ini_get', ['memory_limit', 'post_max_size', 'upload_max_filesize', 'max_execution_time', 'max_input_vars', 'output_buffering', 'short_open_tag', 'request_order']));\n",
            );
            const limits = await fetch(`http://127.0.0.1:${port}/${service}-limits.php`, {
              signal: AbortSignal.timeout(5_000),
            });
            expect(await limits.text(), service).toBe("512M 128M 100M 90 10000 4096  GP");
          });
          yield* Effect.promise(async () => {
            await Bun.write(
              script,
              `<?php header('X-Probe-Cached: ' . (opcache_is_script_cached(__FILE__) ? 'yes' : 'no')); echo 'before';\n`,
            );
            // Newly written scripts are too young for OPcache's file-update protection window.
            await utimes(script, 1, 1);

            const request = () => fetch(url, { redirect: "error", signal: AbortSignal.timeout(5_000) });
            const first = await request();
            expect(first.status, service).toBe(200);
            expect(await first.text(), service).toBe("before");
            const warm = await request();
            expect(warm.status, service).toBe(200);
            expect(warm.headers.get("X-Probe-Cached"), service).toBe("yes");
            expect(await warm.text(), service).toBe("before");

            const replacement = `${script}.new`;
            await Bun.write(replacement, "<?php echo 'after';\n");
            await rename(replacement, script);
            const edited = await request();
            expect(edited.status, service).toBe(200);
            expect(await edited.text(), service).toBe("after");
          });
        }
      }),
  },
];
