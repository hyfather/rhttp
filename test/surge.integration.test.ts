// The landing page on a running instance (gateway + worker, the mock engine): a crowd turns it on,
// and its snapshot shows past requests without anything a visitor sent.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const dir = mkdtempSync(path.join(tmpdir(), "surge-it-"));
const port = 21000 + Math.floor(Math.random() * 20000);
const site = path.resolve(import.meta.dirname, "../site");
Object.assign(process.env, {
  IA_ENGINE: "mock", IA_PORT: String(port), IA_HOST: "127.0.0.1", IA_DATA_DIR: dir, IA_SITE_DIR: site,
  IA_EDGE: "0", IA_OBS_UDP_PORT: "0", IA_EDGE_SYNC_URL: "http://127.0.0.1:9/x", IA_NGINX_STATUS_URL: "", IA_OPS_INTERVAL_S: "0",
  IA_CLIENT_SALT: randomBytes(16).toString("hex"), IA_LOG_LEVEL: "error", IA_CONCURRENCY: "1", IA_TRAFFIC: "0", IA_SPARES: "0",
});

const { config } = await import("../src/config.ts");
const { heartbeat, knobDefaults, openDb, setKnob } = await import("../src/db.ts");
const { createGateway } = await import("../src/gateway.ts");
const { AppStore } = await import("../src/store.ts");
const { toolsFor } = await import("../src/tools.ts");
const { Worker } = await import("../src/worker.ts");
const { MockEngine, quiz } = await import("../src/engine/mock.ts");

// While `held`, runs wait: a line builds up behind the one agent.
let held: Promise<void> | null = null;
const engine = new MockEngine(async (p) => {
  if (p.profile.kind === "http") await held;
  return quiz(p);
});
const base = `http://127.0.0.1:${port}`;
const get = async (url: string, i = 1) => {
  const res = await fetch(base + url, { headers: { "user-agent": "Mozilla/5.0 surge test", "x-real-ip": `198.51.100.${i}` } });
  return { status: res.status, headers: res.headers, json: (await res.json()) as any };
};
const until = async (what: string, ok: () => Promise<boolean>, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) if (await ok()) return;
  assert.fail(`not within ${ms} ms: ${what}`);
};

describe("the landing page on a running instance", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  let db: InstanceType<typeof DatabaseSync>;
  let gw: ReturnType<typeof createGateway>;
  let worker: InstanceType<typeof Worker>;
  before(async () => {
    db = openDb(config.dataDir);
    const store = await AppStore.open(config.dataDir, config.siteDir, db);
    worker = new Worker(db, store, config, engine);
    worker.start();
    gw = createGateway({ db, store, cfg: config });
    await new Promise<void>((r) => gw.server.listen(port, "127.0.0.1", r));
  });
  after(async () => {
    await gw.close();
    await worker.stop(2_000);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("shows past requests: tools and timings, nothing a visitor sent", async () => {
    const reg = await fetch(base + "/api/register", {
      method: "POST",
      headers: { "user-agent": "Mozilla/5.0 surge test", "x-real-ip": "198.51.100.1", "content-type": "application/json" },
      body: JSON.stringify({ username: "surge_secretname", password: "correct horse battery" }),
    });
    assert.equal(reg.status, 201);
    const r = await get("/_ia/info/landing");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("cache-control") ?? "", /^public, max-age=10/);
    const run = r.json.runs.find((x: any) => x.route === "POST /api/register");
    assert.ok(run.spans.some((s: any) => s.k === "calls"), JSON.stringify(run));
    assert.equal(run.status, 201);
    assert.doesNotMatch(JSON.stringify(r.json), /surge_secretname|horse|198\.51\.100|[a-f0-9]{32}/);
    // The copy that ships with the page has to have everything the live one does.
    const shipped = JSON.parse(readFileSync(path.join(site, "public/landing.json"), "utf8"));
    for (const k of Object.keys(r.json)) assert.ok(k in shipped, `landing.json has no ${k}`);
    assert.ok(shipped.runs.length >= 10);
  });

  it("turns on by itself when a line builds up, and says how long the wait is", async () => {
    assert.equal((await get("/_ia/info/surge")).json.landing, false);
    let go!: () => void;
    held = new Promise<void>((r) => (go = r));
    db.prepare("UPDATE jobs SET started_at = finished_at - 5000 WHERE state = 'done'").run(); // recent runs took 5 s
    const crowd = Array.from({ length: 6 }, (_, i) => fetch(base + "/api/me", { headers: { "user-agent": `crowd ${i}`, "x-real-ip": `203.0.113.${i}`, cookie: "session=nope", prefer: "wait=1" } }).then((r) => r.arrayBuffer()));
    await until("the landing page on", async () => (await get("/_ia/info/surge")).json.landing);
    const s = (await get("/_ia/info/surge")).json;
    assert.equal(s.why, "busy");
    assert.ok(s.wait_s >= 12 && s.queued >= 3, JSON.stringify(s));
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'landing.on'").get() as { n: number }).n, 1);
    go();
    held = null;
    await Promise.all(crowd);
  });

  it("calls the ops agent for the crowd, once", () => {
    // IA_OPS_INTERVAL_S=0 leaves the timer off here; the tick itself is what is tested.
    db.prepare("DELETE FROM jobs WHERE kind = 'ops'").run();
    heartbeat(db, "surge", { landing: false, why: null, since: Date.now(), wait_s: 8, queued: 9 });
    assert.equal(worker.opsTick(), true);
    const job = db.prepare("SELECT request FROM jobs WHERE kind = 'ops'").get() as { request: string };
    assert.equal(JSON.parse(job.request).trigger, "crowd");
    db.prepare("DELETE FROM jobs WHERE kind = 'ops'").run();
    assert.equal(worker.opsTick(), false, "not again for the same crowd right away");
  });

  it("the ops agent freezes the numbers for everyone, with a line for visitors, and thaws them", async () => {
    setKnob(db, "landing", "off", "operator"); // clear what the crowd above left on
    await until("the page live", async () => !(await get("/_ia/info/surge")).json.landing);
    const tool = toolsFor("ops", config, {} as never).find((t) => t.name === "freeze_landing")!;
    const ctx = { db, knobDefaults: knobDefaults(config), job: { id: "f".repeat(32), kind: "ops" } } as never;
    const note = "Hello from 198.51.100.7! Lots of people just arrived, hang on.";
    assert.match(JSON.stringify(await tool.run({ frozen: true, note }, ctx)), /owner has switched/);
    setKnob(db, "landing", "auto", "operator");
    assert.match(JSON.stringify(await tool.run({ frozen: true, minutes: 5, note }, ctx)), /"ok":true/);
    await until("frozen", async () => (await get("/_ia/info/surge")).json.landing);
    const s = (await get("/_ia/info/surge")).json;
    assert.equal(s.why, "ops");
    assert.match(s.note, /Lots of people just arrived/);
    assert.doesNotMatch(s.note, /198\.51/);
    const one = (await get("/_ia/info/landing")).json;
    assert.ok(one.frozen);
    db.prepare("DELETE FROM jobs WHERE route = 'POST /api/register'").run();
    await new Promise((r) => setTimeout(r, 10_500)); // past what a live copy is kept for
    assert.deepEqual((await get("/_ia/info/landing")).json, one, "the same copy while it is frozen");
    await tool.run({ frozen: false, note: "The line is gone." }, ctx);
    await until("thawed", async () => !(await get("/_ia/info/surge")).json.landing);
    const after = (await get("/_ia/info/landing")).json;
    assert.equal(after.frozen, null);
    assert.ok(!after.runs.some((r: any) => r.route === "POST /api/register"), "live again");
  });
});
