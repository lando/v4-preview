import type { LandoEvent } from "@lando/sdk/services";

// Never echo arbitrary request data to stderr. Even a hostname can contain a secret.
const publicBuildOrigins = new Set([
  "https://getcomposer.org",
  "https://github.com",
  "https://registry.npmjs.org",
]);

// A timed-out command never returns its buffered output. Report pending downloads
// before CLI cancellation can close them.
export const trackScenarioDownloads = (
  signal: AbortSignal,
  report: (origin: string) => void,
  slowMs = 10_000,
) => {
  const pending = new Map<
    string,
    { count: number; timer: ReturnType<typeof setTimeout>; reported: boolean }
  >();
  const announce = (origin: string) => {
    const entry = pending.get(origin);
    if (entry === undefined || entry.reported) return;
    entry.reported = true;
    report(origin);
  };
  const onAbort = () => {
    for (const origin of pending.keys()) announce(origin);
  };
  signal.addEventListener("abort", onAbort);
  return {
    observe(event: LandoEvent) {
      if (event._tag !== "pre-download" && event._tag !== "post-download") return;
      const origin = event.urlOrigin;
      if (typeof origin !== "string" || !publicBuildOrigins.has(origin)) return;
      const entry = pending.get(origin);
      if (event._tag === "pre-download") {
        if (entry !== undefined) entry.count++;
        else
          pending.set(origin, {
            count: 1,
            timer: setTimeout(() => announce(origin), slowMs),
            reported: false,
          });
      } else if (entry !== undefined && --entry.count === 0) {
        clearTimeout(entry.timer);
        pending.delete(origin);
      }
    },
    dispose() {
      signal.removeEventListener("abort", onAbort);
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
    },
  };
};
