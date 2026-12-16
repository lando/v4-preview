import { statusDocument } from "./http-status-document.ts";

export { type BrowserStatus, renderAppStatusPage } from "./http-status-report.ts";

const serverSteps = [
  ["lando logs", "Inspect the server’s response."],
  ["lando info --web", "Check service status and web addresses."],
] as const;

const pages = {
  "proxy-404": {
    title: "Route not found",
    status: "404 · Lando proxy",
    heading: "Lost in orbit",
    diagnosis: "The proxy is up. No route is serving this URL.",
    journey: ["Browser", "Proxy", "No route"],
    action: "In your project directory",
    first: "<code>lando open</code> Open the app at its current URL.",
    steps: [
      ["lando start", "Start the app if it isn’t running."],
      ["lando info --web", "Use the URL shown, including HTTP or HTTPS and any port."],
      ["lando doctor", "Run diagnostics if the route is still missing."],
    ],
  },
  "server-403": {
    title: "403 Access denied",
    status: "403 · Lando web server",
    heading: "Permission to land denied",
    diagnosis: "The web server is up. It can’t serve this path.",
    journey: ["Browser", "Web server", "Denied"],
    action: "Check access to the file",
    first:
      "Look for a hidden path or a directory without an index file. Check the document root and file permissions.",
    steps: serverSteps,
  },
  "server-404": {
    title: "404 Page not found",
    status: "404 · Lando web server",
    heading: "One planet missing",
    diagnosis: "The web server is up. It can’t find this path.",
    journey: ["Browser", "Web server", "Not found"],
    action: "Check the requested path",
    first:
      "Check the app’s route for this URL. For a static file, verify its location under the document root.",
    steps: serverSteps,
  },
} as const;

const recoveryStyles = `.journey {
      display: grid; grid-template-columns: repeat(3, 1fr); max-width: 30rem;
      list-style: none; margin: 1.5rem auto 0; padding: 0;
    }
    .journey li { position: relative; }
    .journey li + li::before {
      content: ""; position: absolute; right: 50%; top: .75rem; width: 100%; border-top: 2px solid;
    }
    .journey li:last-child { color: var(--accent); font-weight: 700; }
    .journey li:last-child::before { border-top-style: dashed; }
    .journey svg {
      display: block; position: relative; z-index: 1; width: 1.5rem; margin: 0 auto .5rem;
      background: var(--paper); fill: currentColor;
    }
    .steps { display: grid; gap: .75rem; margin: 1rem 0 0; }
    .steps div, .primary { display: grid; grid-template-columns: 12rem 1fr; gap: 1rem; align-items: baseline; }
    .primary { color: var(--ink); font-weight: 600; }
    .steps code { color: var(--text); font-weight: 500; }
    dd { margin: 0; text-wrap: pretty; }
    @media (max-height: 32rem) { .journey { margin-top: 1rem; } }
    @media (max-width: 38rem) {
      .steps div, .primary { grid-template-columns: 1fr; gap: 0; }
    }`;

const stage = (name: string, index: number): string => `<li>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="12"/>
            <path fill="none" stroke="var(--paper)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"
              d="${index === 2 ? "M8 8l8 8m0-8-8 8" : "M6.5 12l4 4 7-8"}"/>
          </svg>
          ${name}
        </li>`;

/** Static documents baked into the proxy startup command and web server images. */
export const renderHttpStatusPage = (page: keyof typeof pages): string => {
  const { title, status, heading, diagnosis, journey, action, first, steps } = pages[page];
  return statusDocument({
    title,
    scene: page,
    styles: recoveryStyles,
    header: `<p class="status">${status}</p>
      <h1>${heading}</h1>
      <p>${diagnosis}</p>
      <ol class="journey" aria-label="Request path">
        ${journey.map(stage).join("\n        ")}
      </ol>`,
    body: `<section>
      <h2>${action}</h2>
      <p${page === "proxy-404" ? ' class="primary"' : ""}>${first}</p>
      <dl class="steps">
        ${steps.map(([command, hint]) => `<div><dt><code>${command}</code></dt><dd>${hint}</dd></div>`).join("\n        ")}
      </dl>
    </section>`,
  });
};

export const renderStarterWelcome = (starter: "node-postgres" | "mean" | "hugo"): string => {
  if (starter === "hugo") {
    return statusDocument({
      starter,
      title: "{{ .Title }} | {{ site.Title }}",
      scene: "aligned",
      header: `<p class="status">Hugo · {{ site.Title }}</p>
      <h1>{{ .Title }}</h1>
      {{ .Content }}`,
      body: `<section>
      <h2>Edit your home page</h2>
      <p>Change <code>content/_index.md</code> to make this page yours.</p>
    </section>
    {{ if site.RegularPages }}
    <section>
      <h2>Pages</h2>
      <ul>
        {{ range site.RegularPages }}
        <li><a href="{{ .RelPermalink }}">{{ .Title }}</a></li>
        {{ end }}
      </ul>
    </section>
    {{ end }}`,
      styles: `ul { padding-left: 1.5rem; margin: 0; }
    @media (max-width: 38rem) { header code { display: inline; } }`,
    });
  }
  const mean = starter === "mean";
  return statusDocument({
    starter,
    title: "Hello from Lando",
    scene: "aligned",
    header: `<p class="status">${mean ? "MEAN" : "Node.js + Postgres"} starter</p>
      <h1>Hello from Lando</h1>
      <p>Your ${mean ? "Express" : "Node.js"} server is serving this page.</p>`,
    body: `<section>
      <h2>Make it yours</h2>
      <p>Edit <code>server.js</code> to change this page. Run <code>lando restart</code> in your project directory, then reload the page.</p>
    </section>`,
  });
};
