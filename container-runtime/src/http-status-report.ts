import { statusDocument } from "./http-status-document.ts";

interface ServiceObservation {
  readonly name: string;
  readonly state: string;
  readonly health?: string;
  readonly readiness?: string;
  readonly urls: readonly string[];
  readonly checks: readonly string[];
}

interface Snapshot {
  readonly kind: "ready" | "started" | "stopped" | "observed" | "attention" | "unknown";
  readonly app: string;
  readonly capturedAt: string;
  readonly selected: boolean;
  readonly services: readonly ServiceObservation[];
}

export type BrowserStatus =
  | { readonly kind: "starting"; readonly deadlineMs: number }
  | { readonly kind: "failed" | "interrupted" | "unavailable" }
  | Snapshot;

const snapshotStates = {
  ready: { title: "Services ready", scene: "aligned" },
  started: { title: "Start complete", scene: "observed" },
  stopped: { title: "Stopped", scene: "stopped" },
  observed: { title: "Service status", scene: "observed" },
  attention: { title: "Needs attention", scene: "attention" },
  unknown: { title: "Status unknown", scene: "unknown" },
} as const;

const snapshotStyles = `main { width: min(100%, 56rem); }
    .scene { max-width: 19rem; }
    header p { text-wrap: balance; }
    .action { margin-top: 1rem; }
    section { display: grid; grid-template-columns: 1fr 1fr; gap: 2rem; }
    section > * { min-width: 0; }
    .long-name { margin-bottom: 1rem; line-break: anywhere; color: var(--ink); }
    dl, dd { margin: 0; }
    dl div { display: flex; flex-wrap: wrap; column-gap: 1rem; }
    dt { flex-basis: 7rem; }
    dd { flex: 1 1 10rem; color: var(--ink); }
    dd span { display: block; }
    a { font-weight: 600; }
    @media (max-width: 44rem) { section { grid-template-columns: 1fr; gap: 1rem; } }`;

const addressLink = (address: string): string => {
  const url = URL.parse(address);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.hostname.includes("*")) {
    return "";
  }
  // Compare the input, not the parsed path: a secret followed by /.. normalizes to the root.
  if (address !== url.origin && address !== `${url.origin}/`) return "";
  const href = Bun.escapeHTML(url.href);
  return `<a href="${href}" rel="noreferrer">${href}</a>`;
};

const observation = (service: ServiceObservation, links: string, index: number): string => {
  const results = service.checks.map((check) => `<span>${Bun.escapeHTML(check)}</span>`).join("");
  const name = Bun.escapeHTML(service.name);
  const heading =
    service.name.length > 32
      ? `<h2>Service ${index + 1}</h2><p class="long-name"><bdi>${name}</bdi></p>`
      : `<h2>${name}</h2>`;
  return `<section>
      <div>
        ${heading}
        <dl>
          <div><dt>State</dt><dd>${Bun.escapeHTML(service.state)}</dd></div>
          ${service.health ? `<div><dt>Health</dt><dd>${Bun.escapeHTML(service.health)}</dd></div>` : ""}
          ${service.readiness ? `<div><dt>Readiness</dt><dd>${Bun.escapeHTML(service.readiness)}</dd></div>` : ""}
          <div><dt>Checks</dt><dd>${results || "No results"}</dd></div>
        </dl>
      </div>
      <div>${links ? `<strong>Web addresses</strong>${links}` : "No confirmed web address"}</div>
    </section>`;
};

const recheck = "Run <code>lando info --web</code> for a new snapshot.";

const snapshot = (view: Snapshot): string => {
  const kind = view.services.length === 0 ? "unknown" : view.kind;
  const { title, scene } = snapshotStates[kind];
  const services = view.services.map((service) => ({
    service,
    links: kind === "stopped" ? "" : service.urls.map(addressLink).join(""),
  }));
  const hasAddresses = services.some(({ links }) => links);
  let action = "";
  if (kind === "stopped") action = "Run <code>lando start --web</code> in your project directory.";
  else if (kind === "attention") {
    action =
      hasAddresses || services.some(({ service }) => service.checks.length > 0)
        ? "Run <code>lando check</code> to test the app’s URLs."
        : "Run <code>lando logs</code> to inspect service output.";
  } else if (kind === "unknown" || !hasAddresses) action = recheck;
  return statusDocument({
    title: `${title} · ${view.app}`,
    scene,
    styles: snapshotStyles,
    header: `<p class="status">Lando · <bdi>${Bun.escapeHTML(view.app)}</bdi></p>
      <h1>${title}</h1>
      <p>${view.selected ? "Selected services" : "All services"} · Snapshot: ${Bun.escapeHTML(view.capturedAt)}</p>
      ${action ? `<p class="action">${action}</p>` : ""}`,
    body:
      services.map(({ service, links }, index) => observation(service, links, index)).join("\n    ") ||
      "<section><h2>No service observations</h2></section>",
  });
};

const startup = (deadline: number): string => {
  if (!Number.isSafeInteger(deadline) || deadline <= 0) {
    return statusDocument({
      title: "Status update unavailable",
      scene: "unknown",
      header: `<p class="status">Lando</p>
      <h1>Status update unavailable</h1>
      <p>Check the terminal for the result. ${recheck}</p>`,
    });
  }
  const heading = "Starting your app";
  const progress = "Waiting for the startup report. You can follow progress in the terminal.";
  const script = `const deadline = ${deadline};
    function timedOut() {
      document.querySelector(".planet").classList.remove("arrive");
      for (const line of document.querySelectorAll("[data-timeout]")) {
        line.firstElementChild.textContent = line.dataset.timeout;
      }
      document.title = document.querySelector("h1").textContent + " | Lando";
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0 || remaining > 86400000) timedOut();
    else if (location.protocol === "file:" && !location.host) {
      if (performance.getEntriesByType("navigation")[0]?.type === "navigate") {
        document.querySelector(".planet").classList.add("arrive");
      }
      let selecting = false;
      addEventListener("pointerdown", () => { selecting = true; });
      for (const event of ["pointerup", "pointercancel", "blur"]) {
        addEventListener(event, () => { selecting = false; });
      }
      function refresh() {
        const left = deadline - Date.now();
        if (left <= 0) timedOut();
        else if (selecting || getSelection()?.isCollapsed === false) setTimeout(refresh, Math.min(1500, left));
        else location.reload();
      }
      setTimeout(refresh, Math.min(1500, remaining));
    }`;
  return statusDocument({
    title: "Starting",
    scene: "starting",
    // Size each line for both messages so the recovery command stays put during selection.
    styles: `[data-timeout] { display: grid; align-items: center; }
    [data-timeout] > *, [data-timeout]::before, [data-timeout]::after { grid-area: 1 / 1; }
    [data-timeout]::before { content: attr(data-initial); visibility: hidden; }
    [data-timeout]::after { content: attr(data-timeout); visibility: hidden; }`,
    header: `<p class="status">Lando</p>
      <h1 data-initial="${heading}" data-timeout="Status update timed out"><span>${heading}</span></h1>
      <div data-initial="${progress}" data-timeout="Automatic updates have stopped. Check the terminal for the result.">
        <p id="progress" role="status">${progress}</p>
      </div>`,
    body: `<section>
      <h2>If the report doesn’t update</h2>
      <p>${recheck}</p>
    </section>`,
    script,
  });
};

export const renderAppStatusPage = (view: BrowserStatus): string => {
  if (view.kind === "starting") return startup(view.deadlineMs);
  if ("services" in view) return snapshot(view);
  const title = {
    failed: "Startup failed",
    interrupted: "Startup interrupted",
    unavailable: "Status unavailable",
  }[view.kind];
  return statusDocument({
    title,
    scene: view.kind === "failed" ? "failed" : "unknown",
    header: `<p class="status">Lando</p>
      <h1>${title}</h1>
      <p>Check the terminal for details. ${recheck}</p>`,
  });
};
