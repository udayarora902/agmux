// gate-security.test.ts — regressions for the Security review of the agmux-team gate (agmux-7/8/9).
import { test, expect, describe } from "bun:test";

const C = await import("../mod/agmux-team/hooks/core");

const now = 1_000_000_000;
const said = (text: string) => ({ text, at: now - 60_000 });

describe("a lone & or |& can't hide a gated command behind bookkeeping", () => {
  for (const cmd of [
    "agmux task ls & git push origin main",
    "agmux inbox PM \"x\" & psql -c 'DELETE FROM users'",
    "agmux decision \"x\" --why y --by PM & pm2 restart api",
    "agmux task ls |& git push",
  ]) test(cmd, () => expect(C.gateMatch(cmd)).not.toBeNull());

  test("redirects >& and &> are not separators", () => {
    expect(C.shellSegments("bun test 2>&1 | tail")).toEqual(["bun test 2>&1", "tail"]);
    expect(C.shellSegments("make &> log")).toEqual(["make &> log"]);
    expect(C.shellSegments("a && b")).toEqual(["a", "b"]);
  });
  test("bookkeeping with an unquoted redirect is not exempt", () =>
    expect(C.gateMatch('agmux task add x "pm2 restart api" > /tmp/x')).not.toBeNull());
  test("bookkeeping whose quoted note mentions a deploy is still exempt", () =>
    expect(C.gateMatch('agmux task set x done --note "pm2 restart api > ok & more"')).toBeNull());
});

describe("team.json can't switch the gate off", () => {
  test("built-in patterns always apply", () => {
    expect(C.gatePatterns([])).toEqual(C.DEFAULT_GATE);
    expect(C.gatePatterns(undefined)).toEqual(C.DEFAULT_GATE);
    expect(C.gatePatterns(["\\bfoo\\b", 3, ""]).slice(-1)).toEqual(["\\bfoo\\b"]);
  });
  test("approval window is clamped to 1..30 minutes", () => {
    expect(C.approvalWindow(1e9)).toBe(30);
    expect(C.approvalWindow(0)).toBe(1);
    expect(C.approvalWindow(undefined)).toBe(20);
  });
  test("writes to the gate's own files are caught; reads and the board are not", () => {
    expect(C.writesGuarded(`echo '{}' > ~/.agmux/team.json`)).toBe(true);
    expect(C.writesGuarded("rm ~/.agmux/sends/a.json")).toBe(true);
    expect(C.writesGuarded("sed -i '' s/x/y/ /Users/u/.agmux/team-state.json")).toBe(true);
    expect(C.writesGuarded("cat ~/.agmux/team.json")).toBe(false);
    expect(C.writesGuarded("echo hi > ~/.agmux/board/x.json")).toBe(false);
    expect(C.guardedPath("/Users/u/.agmux/team.json")).toBe(true);
    expect(C.guardedPath("/Users/u/.agmux/./sends/x.json")).toBe(true);
    expect(C.guardedPath("/Users/u/.agmux/board/agmux.json")).toBe(false);
  });
});

describe("approval: an order or a yes, not a mention", () => {
  for (const t of ["what does the deploy script do?", "remove the comment on line 3", "can you explain the push flow", "I will deploy tomorrow"])
    test(`not a yes: ${t}`, () => expect(C.isApproved(said(t), now)).toBe(false));
  for (const t of ["y", "yes", "deploy 9b69d99 to staging", "push it", "please deploy", "go ahead"])
    test(`a yes: ${t}`, () => expect(C.isApproved(said(t), now)).toBe(true));
});

describe("production must be named", () => {
  test("'live' alone is not production", () => {
    expect(C.prodApproved(said("remove the console.log on the live branch"), now, "delete")).toBe(false);
    expect(C.prodApproved(said("delete the test rows on the live db"), now, "delete")).toBe(true);
    expect(C.prodApproved(said("deploy 9b69d99 to production"), now, "deploy")).toBe(true);
    expect(C.prodApproved(said("should we deploy 9b69d99 to prod?"), now, "deploy")).toBe(false);
  });
  test("a prod yes expires after the short prod window", () =>
    expect(C.prodApproved({ text: "deploy 9b69d99 to prod", at: now - 6 * 60_000 }, now, "deploy", C.PROD_APPROVAL_MIN)).toBe(false));
});
