// The planet path from docs/src/assets/lando-logo.svg, inlined for offline container use.
const planet =
  "M70.25,0A70.25,70.25,0,1,0,140.5,70.25,70.34,70.34,0,0,0,70.25,0Zm0,8.92a61.36,61.36,0,0,1,57.46,39.85c-4.53-2.69-13.49-3.54-25-2.58-1.26.1-2.72,1,.06,1.21,3.3.24,8.22,1.31,9.6,4.12,2.68,5.47-7.53,9-11,10.78v0c-.11-.44-.23-.88-.36-1.33A32.11,32.11,0,1,0,39.44,79.12c.13.44.27.87.42,1.31l0,0c-3.83.36-14.33,2.9-15-3.15-.36-3.11,3.19-6.67,5.84-8.66,2.23-1.67.52-1.64-.6-1C19.75,73,12.62,78.62,10.34,83.36A61.32,61.32,0,0,1,70.25,8.92Zm0,122.66A61.34,61.34,0,0,1,12.61,91.25c5.64,3.52,18.62,4,34.94,1.54A32.12,32.12,0,0,0,101.63,76.9c14.91-6.69,25.5-14,28.48-20a61.34,61.34,0,0,1-59.86,74.69Z";

const four = "M70 0H104V81H121V108H104V136H72V108H0V84ZM72 38L36 81H72Z";
const three =
  "M5 20C32-12 111-12 111 35Q111 56 91 65Q117 72 117 95C117 145 37 154 0 114L21 92C43 117 83 115 83 94Q83 79 55 79H39V54H55Q77 54 77 40C77 22 45 21 25 40Z";

const star = "M0-15Q2-2 13 0Q2 2 0 15Q-2 2-13 0Q-2-2 0-15";
const question = `<path fill="none" stroke="var(--ink)" stroke-width="6" stroke-linecap="round" d="M-10-9C-10-24 11-23 11-10C11-2 0-4 0 5"/>
        <circle cy="17" r="4"/>`;
const orbit = `<g transform="rotate(-12 320 128)">
        <g stroke="currentColor" fill="none" stroke-opacity=".55" stroke-width="2">
          <path d="M24 128a296 88 0 0 1 592 0" stroke-dasharray="6 8"/>
          <path d="M24 128a296 88 0 0 0 592 0"/>
        </g>
        <circle cx="50" cy="164" r="13" stroke="var(--pink)" stroke-width="2" fill="var(--paper)"/>
        <circle cx="50" cy="164" r="7" fill="var(--pink)"/>
        <circle cx="370" cy="215" r="5" fill="var(--pink)"/>
      </g>`;

const incidents = {
  "proxy-404": `<path fill="none" stroke="var(--pink)" stroke-width="3" stroke-linecap="round"
        stroke-dasharray="3 10" d="M437 26c40 5 68 16 84 35s57 42 76-2"/>
      <g transform="translate(583 128) rotate(29)">
        <g class="arrive" stroke="var(--ink)" stroke-width="4" stroke-linejoin="round">
          <path d="M-42 0H42M0-7V-19"/>
          <path fill="var(--pink)" d="M-10-13H10V13H-10zM-16-30A16 16 0 0 0 16-30Z"/>
          <path d="M0-30v-8"/>
          <circle cy="-38" r="2"/>
          <path d="M-46-10h26v20h-26zM20-10h26v20H20z"/>
          <path d="M-33-10V10M33-10V10M-46 0h26M20 0h26" stroke="var(--paper)" stroke-width="2"/>
        </g>
      </g>`,
  "server-403": `<g transform="translate(568 67)">
        <g class="arrive">
          <path fill="var(--paper)" stroke="var(--ink)" stroke-width="5" stroke-linejoin="round"
            d="M0-41Q16-28 36-27C36 12 27 30 0 44C-27 30-36 12-36-27Q-16-28 0-41Z"/>
          <path fill="var(--pink)" d="M0-30Q13-21 27-20Q26 19 0 34Q-26 19-27-20Q-13-21 0-30"/>
          <path d="M-4 2A9 9 0 1 1 4 2L7 15H-7Z"/>
        </g>
      </g>`,
  "server-404": `<g transform="translate(581 67)">
        <circle r="39" fill="var(--paper)" stroke="var(--pink)" stroke-width="3" stroke-dasharray="6 6"/>
        <path stroke="var(--ink)" stroke-width="3" d="M-47 0h16M31 0h16M0-47v16M0 31v16"/>
        <g class="arrive">${question}</g>
      </g>`,
} as const;

const aligned = `<g transform="rotate(-12 320 128)">
        <path stroke="currentColor" stroke-width="2" d="M44 128H596"/>
        <circle cx="113" cy="128" r="15"/>
        <circle cx="187" cy="128" r="32"/>
        <path fill="var(--paper)" d="M174 105a26 26 0 0 0 26 46q-31 0-26-46"/>
        <circle cx="465" cy="128" r="42" fill="var(--paper)" stroke="var(--ink)" stroke-width="5"/>
        <path d="M465 86a42 42 0 0 1 0 84q28-42 0-84"/>
        <path d="M425 140Q472 123 508 123" fill="none" stroke="var(--pink)" stroke-width="6"/>
        <circle cx="554" cy="128" r="12" fill="var(--pink)"/>
      </g>`;

const signals = {
  aligned,
  starting: `<path d="M68 144l146-30M105 171l109-22M180 187l42-9" stroke="var(--ink)" stroke-width="6" stroke-linecap="round"/>`,
  stopped: `<path stroke="var(--ink)" stroke-width="6" stroke-linecap="round" d="M110 207H530M224 228H416"/>`,
  observed: `<ellipse cx="320" cy="128" rx="244" ry="78" transform="rotate(14 320 128)" fill="none" stroke="var(--ink)" stroke-width="3"/>
        <circle cx="517" cy="221" r="16"/>`,
  failed: `<path d="M467 64l58 58m0-58-58 58" stroke="var(--ink)" stroke-width="13" stroke-linecap="round"/>`,
  attention: `<path d="M492 48h16l-3 58h-10z"/><circle cx="500" cy="126" r="9"/>`,
  unknown: `<g transform="translate(488 95) scale(2)">${question}</g>`,
};

export type Scene = keyof typeof incidents | keyof typeof signals;

export const illustration = (scene: Scene): string => {
  const incident = scene === "proxy-404" || scene === "server-403" || scene === "server-404";
  const detail = incident
    ? `<path transform="translate(105 60)" d="${four}"/>
      <path transform="translate(414 60)" d="${scene === "server-403" ? three : four}"/>
      ${incidents[scene]}`
    : signals[scene];
  const motion = incident || scene === "stopped" || scene === "starting" ? "planet" : "planet arrive";
  return `<svg class="scene" viewBox="0 0 640 256" aria-hidden="true">
      ${scene === "stopped" ? "" : orbit}
      <path transform="translate(83 79)" d="${star}"/>
      <path fill="var(--pink)" transform="translate(112 57) scale(.6)" d="${star}"/>
      <path transform="translate(541 194) scale(.8)" d="${star}"/>
      ${detail}
      <g transform="translate(249.75 57.75)">
        <g class="${motion}">
          <circle cx="70.25" cy="70.25" r="70.25" fill="var(--paper)"/>
          <path fill="var(--pink)" d="${planet}"/>
        </g>
      </g>
    </svg>`;
};
