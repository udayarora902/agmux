// screens.ts — regenerate docs/screens/*.txt and print timing numbers.
//   bun test/screens.ts
// Uses the isolated fixture world + tmux -L agmuxtest; never touches real chats.
import fs from "node:fs";
import path from "node:path";
import { makeWorld } from "./fixture";
import { openScreen, capture, click, keys, waitFor, sleep, closeScreen } from "./screen";

const world = makeWorld("screens");
for (const [k, v] of Object.entries(world.env)) process.env[k] = v;
const OUT = path.join(import.meta.dir, "..", "docs", "screens");
fs.mkdirSync(OUT, { recursive: true });
const BIN = path.join(import.meta.dir, "..", "bin", "agmux");
const env = { ...process.env } as Record<string, string>; delete env.TMUX;
const run = (...a: string[]) => Bun.spawnSync([BIN, ...a], { env, stdin: "ignore" });
const T = (...a: string[]) => Bun.spawnSync(["tmux", "-L", "agmuxtest", ...a], { env }).stdout.toString().trim();
const save = (name: string, text: string) => { fs.writeFileSync(path.join(OUT, name), text.replace(/[ \t]+$/gm, "").replace(/\n+$/, "") + "\n"); console.log("wrote docs/screens/" + name); };
const chats = () => T("list-panes", "-s", "-t", "=agmux", "-F", "#{pane_id} #{@agmux_role} #{@agmux_seq}").split("\n").filter((l) => l.includes(" chat ")).sort((a, b) => +a.split(" ")[2] - +b.split(" ")[2]).map((l) => l.split(" ")[0]);
const hook = (pane: string, event: string, payload: object) => {
  const sock = T("display", "-p", "#{socket_path}");
  Bun.spawnSync([path.join(import.meta.dir, "..", "bin", "agmux-hook"), event], { env: { ...env, AGMUX_PANE: "1", TMUX_PANE: pane, TMUX: `${sock},1,0` }, stdin: new TextEncoder().encode(JSON.stringify(payload)) });
};

T("kill-server");
// 1) sidebar TUI rendered as plain text (pure view)
{
  const V = await import("../src/view");
  const TX = await import("../src/text");
  const p = (o: any): any => ({ id: "%1", role: "chat", sid: "s", title: "", cwd: "", state: "idle", ring: false, unread: 0, msg: "", seq: 1, forPane: "", active: false, dead: false, pid: 1, left: 0, top: 0, width: 80, height: 20, floating: false, branch: "", folder: "", ...o });
  const model: any = { activeId: "%2", sidebarActive: false, cursor: 0, saved: 0, scroll: 0, chats: [
    p({ id: "%1", title: "Search quality pass", state: "needs", ring: true, unread: 2, msg: "Claude needs your permission to use Bash", branch: "api-dev", folder: "~/…/api-serveron_Backend" }),
    p({ id: "%2", title: "Billing order ops", state: "working", branch: "billing-dev", folder: "~/Documents/Acme/billing" }),
    p({ id: "%3", title: "Notify stage 3", state: "done", ring: true, unread: 1, msg: "Pushed be 12b36ad to staging.", branch: "feat-notify", folder: "~/…/backend-notify" }),
    p({ id: "%4", title: "Voice typing tool", state: "idle", msg: "Whisper model swapped to small.en", branch: "main", folder: "~/…/Projects/wisprflow" }),
  ] };
  const w = 32, h = 34;
  const v = V.render(model, w, h);
  save("sidebar.txt", v.rows.map((r) => TX.plain(r.spans, w)).join("\n"));
  const e = V.render({ ...model, chats: [], saved: 4 }, 72, 18);
  save("empty.txt", e.rows.map((r) => TX.plain(r.spans, 72)).join("\n"));
}

// 2) the real thing, composed by tmux
const W = 150, H = 40;
let t0 = performance.now();
openScreen(BIN, world.env, W, H);
await waitFor((s) => s.includes("Add a chat"));
const coldStart = Math.round(performance.now() - t0);
save("01-empty.txt", capture());

const adds = ["alpha search", "alpha deploy", "beta notify"];
run("add", adds[0]); await waitFor((s) => s.includes("1 Alpha search pass")); await sleep(200); save("02-one-chat.txt", capture());
run("add", adds[1]); await sleep(400); save("03-two-chats.txt", capture());
run("add", adds[2]); await sleep(400);
const [p1, p2, p3] = chats();
T("select-pane", "-t", p2);
hook(p1, "Notification", { message: "Claude needs your permission to use Bash" });
hook(p3, "Stop", { last_assistant_message: "Pushed be 12b36ad to staging; all 43 tests pass." });
hook(p2, "UserPromptSubmit", { prompt: "go" });
await waitFor((s) => s.includes("✓ done") && s.includes("working…"));
await sleep(200);
save("04-three-chats-rings.txt", capture());

keys("C-b", "a");
await waitFor((s) => s.includes("Search all chats"));
save("05-add-chat-picker.txt", capture());
keys("Escape");
await sleep(300);

// 4 and 6 chats: add new chats in folders
run("add", "--new", world.work.beta); await sleep(400); save("06-four-chats.txt", capture());
run("add", "--new", world.work.alpha); run("add", "--new", world.work.beta); await sleep(500); save("07-six-chats.txt", capture());

// timings: re-attach (bash fast path, no Bun) and sidebar redraw after a hook
keys("C-b", "d"); await sleep(300);
t0 = performance.now();
openScreen(BIN, world.env, W, H);
await waitFor((s) => s.includes("Add chat"));
const reattach = Math.round(performance.now() - t0);
t0 = performance.now();
hook(chats()[3], "Notification", { message: "ring timing" });
await waitFor((s) => s.includes("ring timing"), 3000);
const ring = Math.round(performance.now() - t0);
closeScreen();
T("kill-server");
console.log(JSON.stringify({ coldStartToFirstDrawMs: coldStart, reattachToDrawMs: reattach, hookToRingOnScreenMs: ring }));
void click;
