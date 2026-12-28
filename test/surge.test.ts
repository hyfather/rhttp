// The landing page switch (src/surge.ts): when it turns on, when it turns off again, and which
// past requests the page's snapshot keeps.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { knobDefaults } from "../src/db.ts";
import { calm, crowdForming, ENTER_S, pickRuns, QUIET_MS, step, type Surge, type SurgeInput, SUSTAIN_MS, waitS } from "../src/surge.ts";
import { config } from "../src/config.ts";
import { toolsFor } from "../src/tools.ts";

const quiet: SurgeInput = { queued: 0, oldest_ms: 0, run_ms: 4000, concurrency: 32, worker_seen_ms: 1000, shedding: false, budget_until: null, mode: "auto" };
const T = 1_000_000;
// Feed the same input every 2 s for `ms`, as the gateway does.
const run = (s: Surge, i: Partial<SurgeInput>, from: number, ms: number) => {
  for (let t = from; t <= from + ms; t += 2000) s = step(s, { ...quiet, ...i }, t);
  return s;
};

describe("the landing page switch", () => {
  it("measures the wait at the end of the line, not its length", () => {
    assert.equal(waitS({ queued: 96, run_ms: 4000, concurrency: 32 }), 12);
    assert.equal(waitS({ queued: 96, run_ms: 1000, concurrency: 32 }), 3);
    assert.equal(waitS({ queued: 10, run_ms: 4000, concurrency: 0 }), 40);
  });

  it("stays off for a line that clears by itself, and for one busy tick", () => {
    assert.equal(run(calm(T), { queued: 40 }, T, 60_000).on, false); // a 5 s wait
    let s = step(calm(T), { ...quiet, queued: 400 }, T);
    assert.equal(s.on, false);
    s = step(s, quiet, T + 2000);
    s = step(s, { ...quiet, queued: 400 }, T + 4000);
    assert.equal(s.on, false, "the count starts again after a quiet tick");
  });

  it("turns on once the wait has lasted, from the line or from its oldest request", () => {
    const line = run(calm(T), { queued: 100 }, T, SUSTAIN_MS);
    assert.equal(line.on, true);
    assert.equal(line.why, "busy");
    assert.ok(line.wait_s >= ENTER_S);
    assert.equal(run(calm(T), { queued: 1, oldest_ms: ENTER_S * 1000 }, T, SUSTAIN_MS).on, true);
  });

  it("turns off only after it has been quiet a while, so it doesn't flap", () => {
    const on = run(calm(T), { queued: 100 }, T, SUSTAIN_MS);
    assert.equal(run(on, { queued: 50 }, T + 10_000, 120_000).on, true, "a 6 s wait is not over yet");
    let s = run(on, {}, T + 10_000, QUIET_MS - 2000);
    assert.equal(s.on, true);
    s = step(s, { ...quiet, queued: 100 }, T + 10_000 + QUIET_MS);
    assert.equal(run(s, {}, T + 50_000, QUIET_MS - 2000).on, true, "a new line starts the quiet over");
    assert.equal(run(s, {}, T + 50_000, QUIET_MS).on, false);
  });

  it("turns on at once when nobody could be answered", () => {
    const spent = step(calm(T), { ...quiet, budget_until: T + 600_000 }, T);
    assert.deepEqual([spent.on, spent.why, spent.until], [true, "budget", T + 600_000]);
    assert.equal(step(calm(T), { ...quiet, worker_seen_ms: 60_000 }, T).why, "down");
    assert.equal(step(calm(T), { ...quiet, shedding: true }, T).on, true);
  });

  it("does what the knob says", () => {
    assert.equal(step(calm(T), { ...quiet, mode: "on" }, T).why, "held");
    assert.equal(run(calm(T), { queued: 400, worker_seen_ms: 60_000, mode: "off" }, T, 60_000).on, false);
  });

  it("freezes for as long as the ops agent says, and not past it", () => {
    const f = step(calm(T), { ...quiet, ops_until: T + 60_000 }, T);
    assert.deepEqual([f.on, f.why], [true, "ops"]);
    assert.equal(run(f, { ops_until: T + 60_000 }, T + 2000, 50_000).on, true);
    assert.equal(step(f, quiet, T + 2000).on, false, "ended early, with no line: at once");
    assert.equal(step(f, { ...quiet, queued: 100 }, T + 2000).why, "busy", "ended with a line: the line keeps it");
    assert.equal(step(calm(T), { ...quiet, ops_until: T + 60_000, mode: "off" }, T).on, false, "the owner's off outranks it");
  });

  it("leaves the knob to the owner: the ops agent has its own tool", async () => {
    assert.equal(knobDefaults({ concurrency: 4, syncWaitMs: 1000 }).landing, "auto");
    const tools = toolsFor("ops", config, {} as never);
    const r = await tools.find((t) => t.name === "set_knob")!.run({ name: "landing", value: "off", reason: "test" }, {} as never);
    assert.match(JSON.stringify(r), /freeze_landing/);
    assert.ok(tools.some((t) => t.name === "freeze_landing"));
    const freeze = tools.find((t) => t.name === "freeze_landing")!;
    assert.match(JSON.stringify(await freeze.run({ frozen: true, note: "a visitor asked for it" }, { job: { kind: "http" } } as never)), /only the ops agent/);
  });

  it("calls the ops agent while a line is forming, not for a quiet site or a spent budget", () => {
    const s = { landing: false, why: null, since: T, wait_s: 0, queued: 0 };
    assert.equal(crowdForming(null), false);
    assert.equal(crowdForming(s), false);
    assert.equal(crowdForming({ ...s, wait_s: 7 }), true);
    assert.equal(crowdForming({ ...s, landing: true, why: "busy" }), true);
    assert.equal(crowdForming({ ...s, landing: true, why: "budget" }), false);
  });
});

describe("the snapshot's past requests", () => {
  const row = (i: number, route: string, level = "calm") => ({ i, route, level, created_at: T - i });
  it("keeps the latest few of each kind and the ones on a stronger model", () => {
    const rows = [...Array.from({ length: 50 }, (_, i) => row(i, "GET /api/me")), row(60, "POST /api/login"), row(70, "GET /api/me", "attack")];
    const got = pickRuns(rows, 3);
    assert.deepEqual(got.map((r) => r.i), [0, 1, 2, 60, 70]);
    assert.equal(pickRuns(rows, 50, 10).length, 10);
  });
});
