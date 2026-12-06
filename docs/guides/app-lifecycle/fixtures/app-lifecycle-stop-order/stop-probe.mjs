import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const name = process.argv[2];
const directory = "/app/.stop-probe";
mkdirSync(directory, { recursive: true });
const marker = (suffix) => `${directory}/${suffix}`;
const own = (suffix) => marker(`${name}.${suffix}`);
const log = (text) => appendFileSync(own("log"), `${text}\n`);

const previous = (() => {
  try {
    return Number.parseInt(readFileSync(own("gen"), "utf8"), 10) || 0;
  } catch {
    return 0;
  }
})();
const generation = previous + 1;
writeFileSync(own("gen"), String(generation));
// Keep the log, but don't let a previous launch satisfy the next one's checks.
for (const suffix of ["ready", "stopping", "exited"]) rmSync(own(suffix), { force: true });

const waitFor = (path, timeoutMs) =>
  new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (existsSync(path)) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(poll, 50);
    };
    poll();
  });

const stop = async () => {
  rmSync(own("ready"), { force: true });
  log(`gen=${generation} sigterm t=${Date.now()}`);
  writeFileSync(own("stopping"), String(generation));
  let code = 0;
  if (name === "left" || name === "right") {
    const peer = name === "left" ? "right" : "left";
    code = (await waitFor(marker(`${peer}.stopping`), 15000)) ? 0 : 42;
  } else if (name === "web") {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    writeFileSync(marker("web.exited"), String(generation));
  } else if (name === "db") {
    code = existsSync(marker("web.exited")) ? 0 : 43;
  }
  log(`gen=${generation} exit=${code} t=${Date.now()}`);
  process.exit(code);
};

process.on("SIGTERM", stop);
log(`gen=${generation} ready t=${Date.now()}`);
writeFileSync(own("ready"), String(generation));
setInterval(() => {}, 1000);
