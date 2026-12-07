import { writeFileSync } from "node:fs";

const name = process.env.STOP_NAME ?? "app";
const signalName = process.env.STOP_SIGNAL_NAME ?? "SIGTERM";
const delay = Number(process.env.STOP_DELAY_MS ?? 1500);
const exitCode = Number(process.env.STOP_EXIT_CODE ?? 0);

const shutdown = () => {
  setTimeout(() => {
    // Record which signal arrived: a service set up for SIGUSR1 must fail the
    // marker check when a regression delivers SIGTERM instead.
    writeFileSync(`/app/stopped-${name}.txt`, `stopped ${signalName} ${exitCode}\n`);
    process.exit(exitCode);
  }, delay);
};

// Only the configured signal is handled. A TERM-only default on the SIGUSR1
// service is intentional, so a wrong delivery ends the process unrecorded.
process.once(signalName, shutdown);

// Ready only once the handler exists, so a stop can never arrive before it.
writeFileSync(`/app/ready-${name}.txt`, "");

setInterval(() => {}, 1000);
