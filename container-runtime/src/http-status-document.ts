import { type Scene, illustration } from "./http-status-art.ts";

interface StatusDocument {
  readonly title: string;
  readonly scene: Scene;
  readonly header: string;
  readonly body?: string;
  readonly styles?: string;
}

type PagePolicy =
  | { readonly starter: "hugo" | "mean" | "node-postgres"; readonly script?: never }
  | { readonly starter?: never; readonly script?: string };

const statusMetadata = (script: string | undefined): string => {
  const scriptSource = script ? `'sha256-${Bun.CryptoHasher.hash("sha256", script, "base64")}'` : "'none'";
  return `
  <meta name="robots" content="noindex">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src ${scriptSource}">`;
};

export const statusDocument = (page: StatusDocument & PagePolicy): string => {
  const { title, scene, header, body, styles, script, starter } = page;
  return `<!doctype html>
<html lang="${starter === "hugo" ? "{{ site.Language.Locale }}" : "en"}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">${starter ? "" : statusMetadata(script)}
  <title>${Bun.escapeHTML(title)}${starter ? "" : " | Lando"}</title>
  <style>
    :root {
      color-scheme: light dark;
      --paper: hsl(224 19% 97%);
      --ink: hsl(224 14% 16%);
      --text: hsl(224 7% 36%);
      --pink: #df4090;
      --accent: color-mix(in srgb, var(--pink) 70%, var(--ink));
      --rule: 1px solid color-mix(in srgb, var(--ink) 18%, transparent);
      scrollbar-color: var(--text) var(--paper);
    }
    @media (prefers-color-scheme: dark) {
      :root { --paper: #0f172a; --ink: hsl(224 20% 94%); --text: hsl(224 6% 77%); }
    }
    ::selection { color: var(--ink); background: color-mix(in srgb, var(--pink) 25%, var(--paper)); }
    body {
      box-sizing: border-box; min-height: 100dvh; margin: 0; padding: 2rem 1.5rem;
      display: grid; place-items: center; background: var(--paper); color: var(--text);
      font: 1.125rem/1.6 ui-sans-serif, system-ui, sans-serif; overflow-wrap: anywhere;
    }
    main { width: min(100%, 38rem); min-width: 0; }
    header { max-width: 38rem; margin-inline: auto; text-align: center; text-wrap: balance; }
    .scene { display: block; width: 100%; fill: var(--ink); margin-inline: auto; }
    @media (prefers-reduced-motion: no-preference) {
      .arrive { animation: arrive .6s ease-out; }
      @keyframes arrive { from { transform: translate(-18px, 8px); } }
    }
    p { margin: 0; text-wrap: pretty; }
    .status { margin-top: .5rem; font-weight: 600; font-variant-numeric: tabular-nums; }
    h1, h2, strong { color: var(--ink); }
    h1, h2 { line-height: 1.2; text-wrap: balance; }
    h1 { margin: .5rem 0 1rem; font-size: clamp(2rem, 8vw, 3rem); letter-spacing: -.04em; }
    h2 { margin: 0 0 1rem; font-size: 1.5rem; letter-spacing: -.02em; }
    section { margin-top: 1.5rem; padding-top: 1.5rem; border-top: var(--rule); }
    code { display: inline-block; max-width: 100%; font: 700 1.125rem/1.6 ui-monospace, monospace; color: var(--accent); }
    a { color: var(--accent); text-underline-offset: .2em; }
    a:hover { color: var(--ink); }
    a:active { text-decoration-thickness: .16em; }
    a:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
    section a { display: block; width: fit-content; min-width: 44px; min-height: 44px; box-sizing: border-box; padding-block: .5rem; }
    section a + a, section li + li { margin-top: .5rem; }
    @media (max-width: 38rem) { body { padding-inline: 1rem; font-size: 1.0625rem; } }
    ${styles ?? ""}
    @media (max-height: 32rem) {
      body { padding-block: 1rem; }
      .scene { max-width: 16rem; }
      .status { margin-top: 0; }
      h1 { font-size: 2rem; margin-block: .5rem; }
      h2 { margin-bottom: .5rem; }
      section { margin-top: 1rem; padding-top: 1rem; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      ${illustration(scene)}
      ${header}
    </header>
    ${body ?? ""}
  </main>${script ? `\n  <script>${script}</script>` : ""}
</body>
</html>
`;
};
