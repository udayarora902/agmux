// screen.ts — a "virtual terminal" for tests and docs: an outer tmux server (socket
// agmuxshot) runs `agmux` attached inside one pane, so capture-pane returns the fully
// composed screen (sidebar, borders, headers, × buttons), and send-keys can inject mouse clicks.
export let OUTER = "agmuxshot";
/** Use a separate outer server (so test files never share one). */
export const useShot = (name: string) => { OUTER = name; };

export function outer(...a: string[]) {
  const env = { ...process.env }; delete env.TMUX;
  const p = Bun.spawnSync(["tmux", "-L", OUTER, ...a], { env });
  return p.stdout.toString();
}

export function openScreen(cmd: string, env: Record<string, string>, w = 150, h = 42) {
  outer("kill-server");
  const exports = Object.entries(env).map(([k, v]) => `${k}='${v}'`).join(" ");
  outer("-f", "/dev/null", "new-session", "-d", "-s", "shot", "-x", String(w), "-y", String(h),
    `env -u TMUX ${exports} TERM=xterm-256color ${cmd}`);
  outer("set", "-g", "status", "off");
}

export const capture = () => outer("capture-pane", "-p", "-t", "shot");
export const captureColor = () => outer("capture-pane", "-p", "-e", "-t", "shot");

/** The foreground colour in effect at cell (x, y) of a coloured capture: "r;g;b", a 256 index, or "" (default). */
export function fgAt(screen: string, x: number, y: number): string {
  const line = screen.split("\n")[y] ?? "";
  let fg = "", col = 0;
  const re = /\x1b\[([0-9;]*)m|([\s\S])/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    if (m[2] !== undefined) { if (col === x) return fg; col++; continue; }
    const p = m[1].split(";").map(Number);
    for (let i = 0; i < p.length; i++) {
      if (p[i] === 0 || p[i] === 39) fg = "";
      else if (p[i] === 38 && p[i + 1] === 2) { fg = p.slice(i + 2, i + 5).join(";"); i += 4; }
      else if (p[i] === 38 && p[i + 1] === 5) { fg = String(p[i + 2]); i += 2; }
      else if (p[i] >= 30 && p[i] <= 37) fg = String(p[i] - 30);
      else if (p[i] >= 90 && p[i] <= 97) fg = String(p[i] - 90 + 8);
    }
  }
  return fg;
}

/** Left click at 0-based cell (x, y) of the outer pane. */
export function click(x: number, y: number) {
  outer("send-keys", "-t", "shot", "-l", `\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`);
}
export const keys = (...k: string[]) => outer("send-keys", "-t", "shot", ...k);
export const closeScreen = () => outer("kill-server");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until `pred(screen)` is true (event-driven UIs need a beat to redraw). */
export async function waitFor(pred: (s: string) => boolean, ms = 3000): Promise<string> {
  const end = Date.now() + ms;
  let s = capture();
  while (!pred(s) && Date.now() < end) { await sleep(10); s = capture(); }
  return s;
}

/** Press at (x, y0), drag through the rows in between, release at (x, y1) — like a real mouse drag. */
export async function drag(x: number, y0: number, y1: number) {
  const at = (b: number, y: number, k: string) => `\x1b[<${b};${x + 1};${y + 1}${k}`;
  outer("send-keys", "-t", "shot", "-l", at(0, y0, "M"));
  await sleep(40);
  const step = y1 > y0 ? 1 : -1;
  for (let y = y0 + step; y !== y1 + step; y += step) { outer("send-keys", "-t", "shot", "-l", at(32, y, "M")); await sleep(15); }
  outer("send-keys", "-t", "shot", "-l", at(0, y1, "m"));
}
