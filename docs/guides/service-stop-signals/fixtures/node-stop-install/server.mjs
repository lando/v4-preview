import { writeFileSync } from "node:fs";

console.log("starting server");
writeFileSync("/app/started.txt", "started\n");

process.once("SIGTERM", () => process.exit(0));

setInterval(() => {}, 1000);
