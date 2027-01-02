/** The Linux browser layouts shared by setup, doctor, and uninstall. */
import { join } from "node:path";

type PathSegments = ReadonlyArray<string>;
type PackageLabel = "Snap" | "Flatpak";
export const PACKAGE_CONFIG_DIR = { Snap: ".config", Flatpak: "config" } as const;

interface ChromiumBrowser {
  readonly name: string;
  readonly snap?: string;
  readonly flatpakId: string;
}

const CHROMIUM_BROWSERS: ReadonlyArray<ChromiumBrowser> = [
  { name: "Chromium", snap: "chromium", flatpakId: "org.chromium.Chromium" },
  { name: "Google Chrome", flatpakId: "com.google.Chrome" },
  { name: "Brave", snap: "brave", flatpakId: "com.brave.Browser" },
  { name: "Microsoft Edge", flatpakId: "com.microsoft.Edge" },
  { name: "Opera", snap: "opera", flatpakId: "com.opera.Opera" },
  { name: "Vivaldi", snap: "vivaldi", flatpakId: "com.vivaldi.Vivaldi" },
  { name: "ungoogled-chromium", flatpakId: "io.github.ungoogled_software.ungoogled_chromium" },
];

interface ChromiumInstall {
  readonly browser: string;
  readonly packageLabel: PackageLabel;
  readonly sandbox: PathSegments;
  readonly candidates: ReadonlyArray<PathSegments>;
}

export const CHROMIUM_INSTALLS: ReadonlyArray<ChromiumInstall> = CHROMIUM_BROWSERS.flatMap(
  ({ name, snap, flatpakId }): readonly ChromiumInstall[] => [
    ...(snap === undefined
      ? []
      : [
          {
            browser: name,
            packageLabel: "Snap",
            sandbox: ["snap", snap],
            candidates: [
              ["current", ".pki", "nssdb"],
              ["current", ".local", "share", "pki", "nssdb"],
            ],
          } satisfies ChromiumInstall,
        ]),
    {
      browser: name,
      packageLabel: "Flatpak",
      sandbox: [".var", "app", flatpakId],
      candidates: [
        [".pki", "nssdb"],
        ["data", "pki", "nssdb"],
      ],
    } satisfies ChromiumInstall,
  ],
);

interface GeckoBrowser {
  readonly name: string;
  /** Profile root under `$HOME`, e.g. `.mozilla/firefox` or `.zen`. */
  readonly legacy: PathSegments;
  /** Profile root under `$XDG_CONFIG_HOME`; omitted when the browser has none. */
  readonly xdg?: PathSegments;
  /** Flatpak application id; profiles live under `~/.var/app/<id>/`. */
  readonly flatpakId: string;
  /** Snap name; profiles live under `~/snap/<name>/common/`. */
  readonly snap?: string;
}

const GECKO_BROWSERS: ReadonlyArray<GeckoBrowser> = [
  {
    name: "Firefox",
    legacy: [".mozilla", "firefox"],
    xdg: ["mozilla", "firefox"],
    flatpakId: "org.mozilla.firefox",
    snap: "firefox",
  },
  {
    name: "Zen",
    legacy: [".zen"],
    xdg: ["zen"],
    flatpakId: "app.zen_browser.zen",
  },
  {
    name: "LibreWolf",
    legacy: [".librewolf"],
    xdg: ["librewolf", "librewolf"],
    flatpakId: "io.gitlab.librewolf-community",
  },
  {
    name: "Floorp",
    legacy: [".floorp"],
    xdg: ["floorp"],
    flatpakId: "one.ablaze.floorp",
  },
  {
    name: "Waterfox",
    legacy: [".waterfox"],
    flatpakId: "net.waterfox.waterfox",
  },
];

interface GeckoProfileRoot {
  readonly browser: string;
  readonly legacyRoot: string;
  readonly xdgRoot: string | undefined;
  readonly packaging?: { readonly sandbox: PathSegments; readonly label: PackageLabel };
}

export const geckoProfileRoots = (home: string, xdgConfig: string): ReadonlyArray<GeckoProfileRoot> =>
  GECKO_BROWSERS.flatMap(({ name, legacy, xdg, snap, flatpakId }): ReadonlyArray<GeckoProfileRoot> => {
    const packaged = (sandbox: PathSegments, label: PackageLabel): GeckoProfileRoot => ({
      browser: name,
      legacyRoot: join(home, ...sandbox, ...legacy),
      xdgRoot: xdg === undefined ? undefined : join(home, ...sandbox, PACKAGE_CONFIG_DIR[label], ...xdg),
      packaging: { sandbox, label },
    });
    return [
      {
        browser: name,
        legacyRoot: join(home, ...legacy),
        xdgRoot: xdg === undefined ? undefined : join(xdgConfig, ...xdg),
      },
      ...(snap === undefined ? [] : [packaged(["snap", snap, "common"], "Snap")]),
      packaged([".var", "app", flatpakId], "Flatpak"),
    ];
  });
