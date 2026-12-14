// layout.ts — pure layout math. Builds a tmux layout string for
// [sidebar | grid-of-chats] so the grid re-flows exactly the way we want:
//   1 = full · 2 = side by side · 3 = big left + two right · 4 = 2×2 · 5–6 = 3×2 · more = tiled.

export type Cell =
  | { kind: "leaf"; w: number; h: number; x: number; y: number; id: number }
  | { kind: "row" | "col"; w: number; h: number; x: number; y: number; kids: Cell[] };
// "row" = children left→right ({} in tmux), "col" = children top→bottom ([] in tmux)

/** Split `total` cells into `n` parts separated by 1-cell borders. Earlier parts get the remainder. */
export function splitSizes(total: number, n: number, weights?: number[]): number[] {
  const avail = total - (n - 1);
  if (n <= 0) return [];
  const w = weights ?? Array(n).fill(1);
  const sum = w.reduce((a, b) => a + b, 0);
  const out = w.map((x) => Math.max(1, Math.floor((avail * x) / sum)));
  let rest = avail - out.reduce((a, b) => a + b, 0);
  for (let i = 0; rest > 0; i = (i + 1) % n, rest--) out[i]++;
  for (let i = 0; rest < 0; i = (i + 1) % n) if (out[i] > 1) { out[i]--; rest++; }
  return out;
}

/** How many panes go in each column for n chats on a grid `width` wide. */
export function columnPlan(n: number, width: number, minCol = 38): number[] {
  if (n <= 0) return [];
  const maxCols = Math.max(1, Math.floor((width + 1) / (minCol + 1)));
  let cols: number;
  if (n <= 2) cols = n;
  else if (n === 3) cols = 2; // big left + two stacked right
  else if (n === 4) cols = 2;
  else if (n <= 6) cols = 3;
  else cols = Math.ceil(Math.sqrt(n));
  cols = Math.min(cols, maxCols, n);
  // n === 3 is special: the left column holds one big pane.
  if (n === 3 && cols === 2) return [1, 2];
  const base = Math.floor(n / cols);
  const extra = n % cols;
  // earlier columns take the extra pane (5 → [2,2,1], 7 → [3,2,2])
  return Array.from({ length: cols }, (_, i) => base + (i < extra ? 1 : 0));
}

export function sidebarWidth(windowWidth: number, chats: number): number {
  if (chats === 0) return windowWidth; // empty state: the sidebar is the whole screen
  if (windowWidth >= 140) return 34;
  if (windowWidth >= 110) return 32;
  if (windowWidth >= 90) return 30;
  return Math.max(22, Math.min(26, Math.floor(windowWidth / 3)));
}

/** Layout tree for the chat grid inside the rectangle (x,y,w,h). */
export function gridCell(ids: number[], x: number, y: number, w: number, h: number): Cell {
  const n = ids.length;
  if (n === 1) return { kind: "leaf", x, y, w, h, id: ids[0] };
  const plan = columnPlan(n, w);
  if (plan.length === 1) return stack(ids, x, y, w, h);
  const weights = n === 3 && plan[0] === 1 ? [11, 9] : undefined; // 3: big left ≈55%
  const widths = splitSizes(w, plan.length, weights);
  const kids: Cell[] = [];
  let cx = x, k = 0;
  plan.forEach((count, i) => {
    kids.push(stack(ids.slice(k, k + count), cx, y, widths[i], h));
    k += count; cx += widths[i] + 1;
  });
  return { kind: "row", x, y, w, h, kids };
}

function stack(ids: number[], x: number, y: number, w: number, h: number): Cell {
  if (ids.length === 1) return { kind: "leaf", x, y, w, h, id: ids[0] };
  const hs = splitSizes(h, ids.length);
  let cy = y;
  const kids: Cell[] = ids.map((id, i) => { const c: Cell = { kind: "leaf", x, y: cy, w, h: hs[i], id }; cy += hs[i] + 1; return c; });
  return { kind: "col", x, y, w, h, kids };
}

/** The whole window: sidebar on the left, grid on the right. */
export function windowCell(sidebarId: number, chatIds: number[], W: number, H: number): Cell {
  if (!chatIds.length) return { kind: "leaf", x: 0, y: 0, w: W, h: H, id: sidebarId };
  let sw = sidebarWidth(W, chatIds.length);
  if (W - sw - 1 < 10) sw = Math.max(1, W - 11);
  const side: Cell = { kind: "leaf", x: 0, y: 0, w: sw, h: H, id: sidebarId };
  return { kind: "row", x: 0, y: 0, w: W, h: H, kids: [side, gridCell(chatIds, sw + 1, 0, W - sw - 1, H)] };
}

export function cellToString(c: Cell): string {
  const head = `${c.w}x${c.h},${c.x},${c.y}`;
  if (c.kind === "leaf") return `${head},${c.id}`;
  const inner = c.kids.map(cellToString).join(",");
  return c.kind === "row" ? `${head}{${inner}}` : `${head}[${inner}]`;
}

/** tmux's layout checksum (layout-custom.c: layout_checksum). */
export function checksum(s: string): string {
  let csum = 0;
  for (let i = 0; i < s.length; i++) {
    csum = (csum >> 1) + ((csum & 1) << 15);
    csum += s.charCodeAt(i);
    csum &= 0xffff;
  }
  return csum.toString(16).padStart(4, "0");
}

export function layoutString(sidebarId: number, chatIds: number[], W: number, H: number): string {
  const body = cellToString(windowCell(sidebarId, chatIds, W, H));
  return `${checksum(body)},${body}`;
}

/** Leaves in order with their rectangles (used for × buttons and tests). */
export function leaves(c: Cell): Extract<Cell, { kind: "leaf" }>[] {
  return c.kind === "leaf" ? [c] : c.kids.flatMap(leaves);
}

/** Every split's children must exactly fill the parent (what tmux's layout_check enforces). */
export function validate(c: Cell): boolean {
  if (c.kind === "leaf") return c.w > 0 && c.h > 0;
  const sum = c.kids.reduce((a, k) => a + (c.kind === "row" ? k.w : k.h), 0) + c.kids.length - 1;
  const ok = c.kind === "row" ? sum === c.w && c.kids.every((k) => k.h === c.h && k.y === c.y)
    : sum === c.h && c.kids.every((k) => k.w === c.w && k.x === c.x);
  return ok && c.kids.every(validate);
}

// ---- floating cards (0.4) -----------------------------------------------------------------
// Chats are floating panes ("cards") so each one gets its own full box and the active one is
// outlined all the way round. The tiled layer underneath is just [sidebar | backdrop].

export interface Rect { x: number; y: number; w: number; h: number }

/** Tiled base: sidebar + an empty backdrop pane the cards float over. */
/** Sidebar width: the owner's (dragged) width if set, else the default; always leaves room for cards. */
export function sideWidth(W: number, nChats: number, pref = 0): number {
  let sw = pref > 0 ? pref : sidebarWidth(W, Math.max(1, nChats));
  if (W - sw - 1 < 10) sw = Math.max(1, W - 11);
  return Math.max(1, sw);
}

export function baseLayoutString(sidebarId: number, backdropId: number, W: number, H: number, nChats: number, pref = 0): string {
  const sw = sideWidth(W, nChats, pref);
  const body = cellToString({ kind: "row", x: 0, y: 0, w: W, h: H, kids: [
    { kind: "leaf", x: 0, y: 0, w: sw, h: H, id: sidebarId },
    { kind: "leaf", x: sw + 1, y: 0, w: W - sw - 1, h: H, id: backdropId },
  ] });
  return `${checksum(body)},${body}`;
}

/** Where the cards go: right of the sidebar divider, one blank column on each side. */
export function cardArea(W: number, H: number, nChats: number, pref = 0): Rect {
  const sw = sideWidth(W, nChats, pref);
  const x = Math.min(W - 1, sw + 2);
  return { x, y: 0, w: Math.max(4, W - x - 1), h: H };
}

/** One outer rectangle (border included) per chat, in grid order; neighbours keep a 1-cell gap. */
export function cardRects(n: number, W: number, H: number, pref = 0): Rect[] {
  if (n <= 0) return [];
  const a = cardArea(W, H, n, pref);
  const ids = Array.from({ length: n }, (_, i) => i);
  const byId = new Map(leaves(gridCell(ids, a.x, a.y, a.w, a.h)).map((l) => [l.id, { x: l.x, y: l.y, w: l.w, h: l.h }]));
  return ids.map((i) => byId.get(i)!);
}
