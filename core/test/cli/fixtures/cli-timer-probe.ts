// Install before importing the dispatcher or any of its dependencies. Bun's
// native Timer.hasRef() reflects clear, expiration, unref, and subsequent ref.
const timers = new Map<ReturnType<typeof setTimeout>, Error>();
const track = <T extends typeof setTimeout | typeof setInterval>(name: string, original: T): T =>
  new Proxy(original, {
    apply(target, receiver, args) {
      const timer = Reflect.apply(target, receiver, args);
      timers.set(timer, new Error(`Outstanding ${name}`));
      return timer;
    },
  });
globalThis.setTimeout = track("setTimeout", globalThis.setTimeout);
globalThis.setInterval = track("setInterval", globalThis.setInterval);

if (Bun.argv[2] === "--probe-control") {
  clearTimeout(setTimeout(() => {}, 60_000));
  setInterval(() => {}, 60_000).unref();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  setTimeout(() => {}, 60_000);
  setInterval(() => {}, 60_000);
} else {
  const { runCli } = await import("../../../src/cli/index.ts");
  await runCli({ argv: Bun.argv.slice(2), rootUrl: import.meta.url });
}

for (const [timer, origin] of timers) {
  if (!timer.hasRef()) continue;
  timer.unref();
  process.stderr.write(`${origin.stack}\n`);
  process.exitCode = 1;
}
