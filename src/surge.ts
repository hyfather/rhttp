import { type DB, event, heartbeat } from "./db.ts";
import { log } from "./log.ts";

// The front page's switch. / (site/public/index.html) says what the site is and shows its numbers
// live, without a model run; the quiz is at /play. When more people arrive than the agents can
// answer, the front page freezes: its numbers stop at that moment, so every visitor gets the same
// kept copy, and a new visitor who goes to /play is sent back to it instead of to a long line.
//
// Two things freeze it: the ops agent, when it sees heavy load coming (freeze_landing, src/tools.ts:
// for a while, with a line for visitors), and this, by itself.
//
// Every request here is a model run, so capacity is the number of agents over how long a run
// takes: a few requests a second. A spike shows up as a line, and what a visitor feels is the wait
// at its end. That wait is what this measures, every 2 seconds, in the gateway, without a model:
// a site with no agent to spare can't be asked whether it has an agent to spare.
//
//   wait = requests in line x a recent run's typical time / agents
//
// It turns on when the wait has been ENTER_S or more for SUSTAIN_MS (or the oldest request in line
// has waited that long), and off when it has been under EXIT_S for QUIET_MS: far apart, so a site
// at the edge of its capacity doesn't flap. It also turns on when a new visitor couldn't be
// answered at all: the thinking budget is spent, the ops agent is shedding load, or the worker is
// gone. /play asks before its first model request (quiz.js); a gateway that doesn't answer
// at all is the page's own call. Players already in keep playing through a spike.
//
// The `landing` knob is the owner's: "auto" (all of this), "on" (hold it frozen), "off" (never,
// whatever the ops agent says). IA_LANDING sets what it is until someone turns it.

export type LandingMode = "auto" | "on" | "off";
export const LANDING_MODES: LandingMode[] = ["auto", "on", "off"];
export type SurgeWhy = "busy" | "budget" | "down" | "held" | "ops";

export const ENTER_S = 12;
export const EXIT_S = 3;
export const SUSTAIN_MS = 4_000;
export const QUIET_MS = 30_000;
// A line this long wakes the ops agent (src/worker.ts), before the switch would act by itself.
export const FORMING_S = 6;
const DOWN_MS = 20_000; // a worker's heartbeat is every 5 s; a restart is a few seconds without one
const DEFAULT_RUN_MS = 4_000; // what a run is assumed to take before there is any history

export interface SurgeInput {
  queued: number;
  oldest_ms: number; // how long the oldest request in line has waited
  run_ms: number; // a recent run's typical time
  concurrency: number;
  worker_seen_ms: number; // since the worker's last heartbeat
  shedding: boolean;
  budget_until: number | null; // when the site's thinking budget frees up, while it is out
  mode: LandingMode;
  ops_until?: number | null; // the ops agent froze it until then
}

export interface Surge {
  on: boolean;
  why: SurgeWhy | null;
  since: number; // when `on` last changed
  wait_s: number; // what a request joining the line now would wait
  queued: number;
  until: number | null; // when it is expected to end, where that is known (the budget)
  over_since: number | null; // the wait has been over ENTER_S since
  calm_since: number | null; // nothing has been wrong since
}

export const calm = (now: number): Surge => ({ on: false, why: null, since: now, wait_s: 0, queued: 0, until: null, over_since: null, calm_since: null });

export function waitS(i: Pick<SurgeInput, "queued" | "run_ms" | "concurrency">): number {
  return (Math.max(0, i.queued) * Math.max(0, i.run_ms)) / Math.max(1, i.concurrency) / 1000;
}

// One tick: what the switch does with what it sees now. Pure, so it can be tested.
export function step(prev: Surge, i: SurgeInput, now: number): Surge {
  const wait = waitS(i);
  const next = (on: boolean, why: SurgeWhy | null, o: Partial<Surge> = {}): Surge => ({
    on, why, since: on === prev.on ? prev.since : now, wait_s: Math.round(wait), queued: i.queued, until: null, over_since: null, calm_since: null, ...o,
  });
  if (i.mode === "off") return next(false, null);
  // No new visitor could be answered: nothing to wait for before saying so.
  if (i.mode === "on") return next(true, "held");
  if (i.worker_seen_ms > DOWN_MS) return next(true, "down");
  if (i.budget_until !== null) return next(true, "budget", { until: i.budget_until });
  if (i.shedding) return next(true, "busy");
  if (i.ops_until && i.ops_until > now) return next(true, "ops");
  const over = wait >= ENTER_S || i.oldest_ms >= ENTER_S * 1000;
  if (!prev.on) {
    const since = over ? (prev.over_since ?? now) : null;
    return since !== null && now - since >= SUSTAIN_MS ? next(true, "busy") : next(false, null, { over_since: since });
  }
  const clear = wait < EXIT_S && i.oldest_ms < EXIT_S * 1000;
  // A freeze someone put on ends when they end it, if there is no line: nothing to wait out.
  if (clear && (prev.why === "ops" || prev.why === "held")) return next(false, null);
  const quiet = clear ? (prev.calm_since ?? now) : null;
  // What turned it on has passed; the reason shown is the line's until it has been quiet a while.
  return quiet !== null && now - quiet >= QUIET_MS ? next(false, null) : next(true, "busy", { calm_since: quiet });
}

// The ops agent's freeze: until when, and the line it wrote for visitors.
export const FREEZE_MAX_MIN = 60;
export interface Freeze { until: number; note: string; by: string }
export function readFreeze(db: DB, now = Date.now()): Freeze | null {
  try {
    const r = db.prepare("SELECT data FROM heartbeats WHERE name = 'landing_freeze'").get() as { data: string } | undefined;
    const f = r ? (JSON.parse(r.data) as Freeze | null) : null;
    return f && f.until > now ? f : null;
  } catch {
    return null;
  }
}
export function writeFreeze(db: DB, f: Freeze | null): void {
  heartbeat(db, "landing_freeze", f);
}

// The switch as the gateway last saw it, for the worker's process: what the ops agent is told,
// and whether a crowd is forming that it hasn't been woken for.
export interface SurgeSeen { landing: boolean; why: SurgeWhy | null; since: number; wait_s: number; queued: number }
export function readSurge(db: DB, now = Date.now()): SurgeSeen | null {
  try {
    const r = db.prepare("SELECT at, data FROM heartbeats WHERE name = 'surge'").get() as { at: number; data: string } | undefined;
    return r && now - r.at < 15_000 ? (JSON.parse(r.data) as SurgeSeen) : null;
  } catch {
    return null;
  }
}
export function surgeForOps(db: DB) {
  const s = readSurge(db), f = readFreeze(db);
  if (!s) return undefined;
  return {
    frozen: s.landing,
    ...(s.landing ? { why: s.why, since: new Date(s.since).toISOString() } : {}),
    wait_for_a_new_request_s: s.wait_s,
    freezes_by_itself_at_s: ENTER_S,
    your_freeze: f ? { until: new Date(f.until).toISOString(), note: f.note } : null,
  };
}
export const crowdForming = (s: SurgeSeen | null): boolean => !!s && (s.wait_s >= FORMING_S || (s.landing && s.why === "busy"));

export class SurgeMonitor {
  current: Surge;
  private freeze: Freeze | null = null;
  private db: DB;
  private given: () => { concurrency: number; shedding: boolean; mode: unknown; budget_until: number | null };
  private started: number;

  constructor(db: DB, given: SurgeMonitor["given"], now = Date.now()) {
    this.db = db;
    this.given = given;
    this.started = now;
    this.current = calm(now);
  }

  refresh(now = Date.now()): Surge {
    try {
      const q = this.db.prepare("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM jobs WHERE kind = 'http' AND state = 'queued'").get() as { n: number; oldest: number | null };
      const runs = (this.db
        .prepare("SELECT finished_at - started_at AS ms FROM jobs WHERE kind = 'http' AND state = 'done' AND started_at IS NOT NULL AND finished_at > ? ORDER BY finished_at DESC LIMIT 100")
        .all(now - 600_000) as { ms: number }[]).map((r) => r.ms);
      const hb = this.db.prepare("SELECT at FROM heartbeats WHERE name = 'worker'").get() as { at: number } | undefined;
      const g = this.given();
      const was = this.current;
      this.freeze = readFreeze(this.db, now);
      this.current = step(was, {
        queued: q.n,
        oldest_ms: q.oldest === null ? 0 : now - q.oldest,
        run_ms: runs.length ? runs.reduce((a, b) => a + b, 0) / runs.length : DEFAULT_RUN_MS,
        concurrency: g.concurrency,
        // A gateway that has just started gives the worker the same time to show up.
        worker_seen_ms: now - Math.max(hb?.at ?? 0, this.started),
        shedding: g.shedding,
        budget_until: g.budget_until,
        ops_until: this.freeze?.until ?? null,
        mode: LANDING_MODES.includes(g.mode as LandingMode) ? (g.mode as LandingMode) : "auto",
      }, now);
      const c = this.current;
      heartbeat(this.db, "surge", { landing: c.on, why: c.why, since: c.since, wait_s: c.wait_s, queued: c.queued });
      if (c.on !== was.on) {
        const data = { why: c.why ?? was.why, wait_s: c.wait_s, queued: c.queued, ...(c.on ? {} : { lasted_s: Math.round((now - was.since) / 1000) }) };
        event(this.db, c.on ? "warn" : "info", c.on ? "landing.on" : "landing.off", data);
        log[c.on ? "warn" : "info"](c.on ? "landing.on" : "landing.off", data);
      }
    } catch (e) {
      log.warn("surge.refresh_failed", { error: (e as Error).message });
    }
    return this.current;
  }

  // GET /_ia/info/surge: what / and /play ask. No one's request, only the line.
  publicInfo() {
    const { on, why, since, wait_s, queued, until } = this.current;
    // The ops agent's line is shown whatever froze the page, as long as it holds.
    return { landing: on, why, since, wait_s, queued, until, note: on ? (this.freeze?.note ?? null) : null };
  }
}

// Which past requests the snapshot keeps: the latest few of every kind, so a visitor sees a login
// and an answer and not forty page loads, and every one that ran on a stronger model.
export function pickRuns<T extends { route: string; level: string | null; created_at: number }>(rows: T[], perRoute = 6, max = 40): T[] {
  const seen = new Map<string, number>();
  const raised = rows.filter((r) => r.level && r.level !== "calm").slice(0, perRoute);
  const keep = new Set<T>(raised);
  for (const r of rows) {
    if (keep.has(r)) continue;
    const n = seen.get(r.route) ?? 0;
    if (n >= perRoute) continue;
    seen.set(r.route, n + 1);
    keep.add(r);
  }
  return [...keep].sort((a, b) => b.created_at - a.created_at).slice(0, max);
}
