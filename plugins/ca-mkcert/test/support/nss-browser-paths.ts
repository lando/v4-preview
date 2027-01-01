export const GECKO_FORKS = [
  {
    name: "Zen",
    legacy: ".zen",
    xdg: "zen",
    flatpakLegacy: ".var/app/app.zen_browser.zen/.zen",
    flatpakXdg: ".var/app/app.zen_browser.zen/config/zen",
  },
  {
    name: "LibreWolf",
    legacy: ".librewolf",
    xdg: "librewolf/librewolf",
    flatpakLegacy: ".var/app/io.gitlab.librewolf-community/.librewolf",
    flatpakXdg: ".var/app/io.gitlab.librewolf-community/config/librewolf/librewolf",
  },
  {
    name: "Floorp",
    legacy: ".floorp",
    xdg: "floorp",
    flatpakLegacy: ".var/app/one.ablaze.floorp/.floorp",
    flatpakXdg: ".var/app/one.ablaze.floorp/config/floorp",
  },
  {
    name: "Waterfox",
    legacy: ".waterfox",
    xdg: undefined,
    flatpakLegacy: ".var/app/net.waterfox.waterfox/.waterfox",
    flatpakXdg: undefined,
  },
] as const;

export const CHROMIUM_SANDBOXES = [
  {
    name: "Brave (Snap)",
    browser: "Brave",
    legacy: "snap/brave/current/.pki/nssdb",
    fallback: "snap/brave/current/.local/share/pki/nssdb",
  },
  {
    name: "Opera (Snap)",
    browser: "Opera",
    legacy: "snap/opera/current/.pki/nssdb",
    fallback: "snap/opera/current/.local/share/pki/nssdb",
  },
  {
    name: "Vivaldi (Snap)",
    browser: "Vivaldi",
    legacy: "snap/vivaldi/current/.pki/nssdb",
    fallback: "snap/vivaldi/current/.local/share/pki/nssdb",
  },
  {
    name: "Brave (Flatpak)",
    browser: "Brave",
    legacy: ".var/app/com.brave.Browser/.pki/nssdb",
    fallback: ".var/app/com.brave.Browser/data/pki/nssdb",
  },
  {
    name: "Microsoft Edge (Flatpak)",
    browser: "Microsoft Edge",
    legacy: ".var/app/com.microsoft.Edge/.pki/nssdb",
    fallback: ".var/app/com.microsoft.Edge/data/pki/nssdb",
  },
  {
    name: "Opera (Flatpak)",
    browser: "Opera",
    legacy: ".var/app/com.opera.Opera/.pki/nssdb",
    fallback: ".var/app/com.opera.Opera/data/pki/nssdb",
  },
  {
    name: "Vivaldi (Flatpak)",
    browser: "Vivaldi",
    legacy: ".var/app/com.vivaldi.Vivaldi/.pki/nssdb",
    fallback: ".var/app/com.vivaldi.Vivaldi/data/pki/nssdb",
  },
  {
    name: "ungoogled-chromium (Flatpak)",
    browser: "ungoogled-chromium",
    legacy: ".var/app/io.github.ungoogled_software.ungoogled_chromium/.pki/nssdb",
    fallback: ".var/app/io.github.ungoogled_software.ungoogled_chromium/data/pki/nssdb",
  },
] as const;
