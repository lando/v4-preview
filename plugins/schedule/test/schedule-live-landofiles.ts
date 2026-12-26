import { DEBIAN_IMAGE } from "./schedule-live-support.ts";

export type ScheduleMode = "full" | "edited" | "none";

export const SCHEDULE_ZONE = "America/Chicago";
/** A fixed wall-clock time whose instant depends on the zone the scheduler applies. */
export const ZONED_EVERY = "0 3 * * *";
export const MINUTELY_EVERY = "* * * * *";

/**
 * A job body that `$HOME`, `$$`, both quote kinds, a backslash, a line break,
 * and non-ASCII text must reach `sh -c` unchanged. It writes its evidence file
 * whole, so a reader never sees half of it.
 */
const VERBATIM_RUN = [
  `printf '%s|%s|%s\\n' "$HOME" "$$" "$(printenv HOME)" > /app/verbatim.tmp`,
  // Not String.raw: Bun's transpiler escapes non-ASCII text in a raw template.
  `printf '%s|%s|%s\\n' 'it is "double"' "it's 'single'" 'back\\slash ünï ✓' >> /app/verbatim.tmp`,
  "mv /app/verbatim.tmp /app/verbatim.txt",
];
/** The second line the verbatim job writes, as the shell must produce it. */
export const VERBATIM_TEXT = `it is "double"|it's 'single'|back\\slash ünï ✓`;

const identityProbe = (prefix: string): string =>
  `id -u; id -g; echo $HOME; pwd; mkdir -p /app; id -u > /app/${prefix}-uid.txt; id -g > /app/${prefix}-gid.txt; echo $HOME > /app/${prefix}-home.txt; pwd > /app/${prefix}-pwd.txt`;

const block = (lines: ReadonlyArray<string>): ReadonlyArray<string> => [
  "        run: |",
  ...lines.map((line) => `          ${line}`),
];

const jobsFor = (mode: ScheduleMode, image: string): ReadonlyArray<string> => {
  if (mode === "none") return [];
  const touched = mode === "edited" ? "/app/restarted.txt" : "/app/scheduled.txt";
  // A block scalar proves a multi-line job runs as one script: the second line
  // produces the file this suite waits for after the restart.
  return [
    "    schedule:",
    "      - name: tick",
    '        every: "@every 1s"',
    ...block([identityProbe("scheduled"), `touch ${touched}`]),
    "      - name: vendor",
    '        every: "@every 1s"',
    '        run: "if [ -f /app/vendor/marker ] && [ ! -f /app/vendor-seen.txt ]; then cp /app/vendor/marker /app/vendor-seen.txt; fi"',
    "      - name: chatty",
    '        every: "@every 1s"',
    '        run: "echo chatty-out; echo chatty-err >&2"',
    // Outlasts its one-second interval. A run that finds the lock started while
    // another was going, which the scheduler must never allow.
    "      - name: slow",
    '        every: "@every 1s"',
    ...block([
      "mkdir /tmp/slow-lock 2>/dev/null || { touch /app/overlapped.txt; exit 0; }",
      "if [ -f /app/slow-first.txt ]; then touch /app/slow-second.txt; else touch /app/slow-first.txt; fi",
      "sleep 3",
      "rmdir /tmp/slow-lock",
    ]),
    // Always in progress, so a stop always interrupts one of its runs.
    "      - name: long",
    '        every: "@every 1s"',
    '        run: "sleep 600"',
    "      - name: verbatim",
    '        every: "@every 1s"',
    ...block(VERBATIM_RUN),
    "      - name: zoned",
    `        every: "${ZONED_EVERY}"`,
    '        run: "true"',
    "      - name: minutely",
    `        every: "${MINUTELY_EVERY}"`,
    '        run: "true"',
    "      - name: second",
    '        every: "@every 1s"',
    '        user: "1002"',
    `        run: "touch /app/other.txt && ${identityProbe("other")}"`,
    ...(image === DEBIAN_IMAGE
      ? [
          "      - name: named",
          '        every: "@every 1s"',
          '        user: "nobody"',
          `        run: "touch /app/nobody.txt && ${identityProbe("nobody")}"`,
        ]
      : []),
    // The only job of its sidecar, so nothing but a manual run writes that record.
    "      - name: idle",
    '        every: "@yearly"',
    '        user: "1003"',
    '        run: "echo idle-ran"',
    "      - name: yearly",
    '        every: "@yearly"',
    '        run: "echo yearly-ran"',
    "      - name: failing",
    '        every: "@yearly"',
    '        run: "echo failing-stdout; exit 3"',
    "      - name: cancel",
    '        every: "@yearly"',
    '        run: "sleep 300 & echo $! > /app/cancel-pid.txt; wait"',
  ];
};

/** Idles until either image's stop signal arrives, so no authored service waits out the grace period. */
const IDLE_COMMAND = `    command: ["sh", "-c", "trap 'exit 0' TERM WINCH; while :; do sleep 1; done"]`;

const APP_HEADER = (appName: string): ReadonlyArray<string> => [
  `name: ${appName}`,
  "runtime: 4",
  "agentEnv:",
  "  enabled: false",
  "sshAgent:",
  "  mode: managed",
  "gpgAgent:",
  "  forward: false",
  "router:",
  "  enabled: false",
  "services:",
];

export const landofile = (input: {
  readonly appName: string;
  readonly image: string;
  readonly port: number;
  readonly mode: ScheduleMode;
}): string =>
  [
    ...APP_HEADER(input.appName),
    "  web:",
    "    type: compose",
    `    image: ${input.image}`,
    IDLE_COMMAND,
    '    user: "1001"',
    "    home: false",
    "    appMount:",
    "      target: /app",
    "      excludes: [vendor]",
    "    environment:",
    `      TZ: ${SCHEDULE_ZONE}`,
    "    ports:",
    `      - "127.0.0.1:${input.port}:80"`,
    "    depends_on:",
    "      - db",
    ...jobsFor(input.mode, input.image),
    "  db:",
    "    type: compose",
    `    image: ${input.image}`,
    IDLE_COMMAND,
    "    home: false",
    "    appMount: false",
    "",
  ].join("\n");

export const sidecarNames = (image: string): ReadonlyArray<string> =>
  image === DEBIAN_IMAGE
    ? ["web-schedule", "web-schedule-1002", "web-schedule-1003", "web-schedule-nobody"]
    : ["web-schedule", "web-schedule-1002", "web-schedule-1003"];

/**
 * A PHP service with a build step in each phase and `init: true`. The image
 * step stamps the image with its build time, and the app step appends to a
 * file in the app, so a step that runs again leaves a trace. The job orphans a
 * background process each second, which the scheduler must reap.
 */
export const phpLandofile = (input: { readonly appName: string; readonly edited: boolean }): string =>
  [
    ...APP_HEADER(input.appName),
    "  app:",
    '    type: "php:8.3"',
    "    via: cli",
    "    init: true",
    "    build:",
    "      artifact:",
    "        - run: date +%s%N > /opt/build-stamp",
    "          user: root",
    "      app:",
    "        - echo app-step >> /app/build-app.log",
    "    schedule:",
    "      - name: orphans",
    '        every: "@every 1s"',
    input.edited
      ? '        run: "sleep 1 & touch /app/edited.txt; exit 0"'
      : '        run: "sleep 1 & exit 0"',
    "",
  ].join("\n");
