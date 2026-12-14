// text.ts — terminal cell widths, truncation and a tiny styled-span renderer.

function cpWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0x200d) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) || (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

export function width(s: string): number {
  let w = 0;
  for (const ch of s) w += cpWidth(ch.codePointAt(0)!);
  return w;
}

/** Cut to `max` cells, ending in "…" when cut. */
export function truncate(s: string, max: number): string {
  if (max <= 0) return "";
  if (width(s) <= max) return s;
  let out = "", w = 0;
  for (const ch of s) {
    const cw = cpWidth(ch.codePointAt(0)!);
    if (w + cw > max - 1) break;
    out += ch; w += cw;
  }
  return out + "…";
}

export const padEnd = (s: string, n: number) => s + " ".repeat(Math.max(0, n - width(s)));

// ---- styled spans -----------------------------------------------------------------------

export interface Style { fg?: string; bg?: string; bold?: boolean; dim?: boolean }
export type Span = [string, Style?];

const hex = (h: string) => { const n = parseInt(h.slice(1), 16); return `${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}`; };

export function sgr(st: Style = {}): string {
  let s = "\x1b[0";
  if (st.bold) s += ";1";
  if (st.dim) s += ";2";
  if (st.fg) s += ";38;2;" + hex(st.fg);
  if (st.bg) s += ";48;2;" + hex(st.bg);
  return s + "m";
}

/** Render spans into exactly `w` cells (truncating the last spans if needed). `fill` paints the rest. */
export function line(spans: Span[], w: number, fill: Style = {}): string {
  let out = "", used = 0;
  for (const [text, st] of spans) {
    if (used >= w) break;
    const t = width(text) > w - used ? truncate(text, w - used) : text;
    out += sgr({ ...fill, ...st }) + t;
    used += width(t);
  }
  return out + sgr(fill) + " ".repeat(Math.max(0, w - used)) + "\x1b[0m";
}

/** Same layout, no escape codes — for text snapshots and tests. */
export function plain(spans: Span[], w: number): string {
  let out = "", used = 0;
  for (const [text] of spans) {
    if (used >= w) break;
    const t = width(text) > w - used ? truncate(text, w - used) : text;
    out += t; used += width(t);
  }
  return out + " ".repeat(Math.max(0, w - used));
}
