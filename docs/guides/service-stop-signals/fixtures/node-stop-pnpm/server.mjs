import { writeFileSync } from "node:fs";

const name = process.env.STOP_NAME ?? "app";
const signalName = process.env.STOP_SIGNAL_NAME ?? "SIGTERM";

process.once(signalName, () => {
  setTimeout(() => {
    writeFileSync(`/app/stopped-${name}.txt`, `stopped ${signalName} 0\n`);
    process.exit(0);
  }, 1500);
});

// Ready only once the handler exists, so a stop can never arrive before it.
writeFileSync(`/app/ready-${name}.txt`, "");

setInterval(() => {}, 1000);
