"use strict";
// The front page (index.html): what the site is, its numbers and its past requests.
//
//   - Live: the numbers are asked for again every 15 s or so while someone is looking. Under heavy
//     load the page is frozen (src/surge.ts: by the ops agent, or by itself): the backend hands out
//     one copy, the page stops asking for more, and says since when.
//   - Whether there is room: GET /_ia/info/surge, asked again every 10 s or so, spread out so a
//     crowd doesn't ask at once. When there is, a button appears. Nobody is sent in by themselves:
//     everyone waiting here would arrive together and fill the line again.
//   - One answer for all the data: GET /_ia/info/landing (no model run, kept by the CDN),
//     else the copy this browser kept, else /landing.json, which ships with the page and is there
//     when the backend isn't.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const plural = (n, one, many = one + "s") => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
  const dur = (ms) => (ms < 1 ? "<1 ms" : ms < 995 ? `${Math.round(ms)} ms` : ms < 59_500 ? `${(ms / 1000).toFixed(1)} s` : ms < 5_400_000 ? plural(Math.round(ms / 60_000), "minute") : ms < 129_600_000 ? plural(Math.round(ms / 3_600_000), "hour") : plural(Math.round(ms / 86_400_000), "day"));
  const usd = (c) => (c === 0 ? "$0" : c < 0.0001 ? "<$0.0001" : c < 0.01 ? "$" + c.toFixed(4) : c < 1 ? "$" + c.toFixed(3) : "$" + c.toFixed(c % 1 ? 2 : 0));
  // "openai/gpt-6-luna" -> "GPT-6 Luna", "claude-opus-5-5" -> "Claude Opus 5.5"
  const model = (id) =>
    id === "mock" ? "Mock engine"
    : String(id ?? "A model").replace(/^.*\//, "").replace(/-(\d+)-(\d+)(?=$|-)/, "-$1.$2").replace(/^gpt-(\d)/, "GPT\u2011$1").replace(/^glm\b/, "GLM").split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
  const NAMES = {
    "GET /api/quiz": "Next question",
    "POST /api/quiz/answer": "Answer",
    "GET /api/me": "Session check",
    "GET /api/name": "Name suggestion",
    "GET /api/leaderboard": "Leaderboard",
    "POST /api/register": "Sign-up",
    "POST /api/login": "Login",
    "POST /api/logout": "Logout",
  };
  const named = (route) => NAMES[route] ?? (route === "(no route)" || /\*/.test(route) ? "Other" : route);

  // ---------- is there room ----------
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const AGAIN = "This page keeps checking and will show a button when you can play.";
  const GATE = {
    open: () => ["open", "Try it out", ""],
    busy: (s) => ["full", "The quiz is full right now", `More people are here than there are agents to answer them.${s.wait_s >= 5 ? ` A new request would wait about ${plural(s.wait_s, "second")}.` : ""} ${AGAIN}`],
    budget: (s) => ["shut", "The model budget is spent", `Every request costs money, so the site has a cap.${s.until ? ` It opens again around ${clock(s.until)}.` : ""} ${AGAIN}`],
    down: () => ["shut", "The agents are offline", `Everything below still works. ${AGAIN}`],
    ops: () => ["full", "The site is under heavy load", AGAIN],
    held: () => ["full", "The quiz is taking a break", AGAIN],
  };
  // Played here before (quiz.js, nav.js): they may go on through a crowd.
  const known = (() => {
    try {
      return !!(localStorage.getItem("quiz.creds") || localStorage.getItem("nav.me"));
    } catch {
      return false;
    }
  })();
  let shown = "", busy = false;
  function gate(s) {
    const was = busy;
    busy = !!s.landing;
    if (was && !busy) refresh(); // thawed: live again
    age();
    const why = s.landing ? (GATE[s.why] ? s.why : "busy") : "open";
    const [state, h, p] = GATE[why](s);
    const note = s.note ?? "";
    if (h + p + note === shown) return; // a screen reader hears changes only
    shown = h + p + note;
    $("gate").dataset.state = state;
    $("gate-h").textContent = h;
    $("gate-p").textContent = p;
    $("gate-p").hidden = !p;
    $("gate-note").hidden = !note;
    $("gate-note").replaceChildren(el("b", "", "From the agent on call"), note);
    const through = why === "busy" || why === "held" || why === "ops";
    $("gate-play").hidden = why !== "open" && !(through && known);
    $("gate-play").textContent = known ? "Keep playing" : "Play the quiz";
    $("gate-in").hidden = !through || known;
    $("gate-fool").hidden = why !== "open"; // the arena asks the same agents
  }
  let timer = 0;
  async function check() {
    clearTimeout(timer);
    let s = { landing: true, why: "down" };
    try {
      const r = await fetch("/_ia/info/surge", { signal: AbortSignal.timeout(6000) });
      if (r.ok) s = await r.json();
      else if (r.status < 500) s = { landing: false }; // a backend from before this page: it has no switch
    } catch {
      /* no answer: down */
    }
    gate(s);
    timer = setTimeout(() => !document.hidden && check(), (s.landing ? 8_000 : 15_000) * (1 + Math.random() * 0.6));
  }
  document.addEventListener("visibilitychange", () => !document.hidden && (check(), refresh()));

  // ---------- the numbers ----------
  function stats(d) {
    const all = d.bench.groups.filter((g) => g.route === null);
    const n = all.reduce((a, g) => a + g.n, 0), mean = (k) => all.reduce((a, g) => a + (g[k] ?? 0) * g.n, 0) / n;
    const rows = [["Requests, last 24 h", d.runs_24h.toLocaleString("en-US"), "each one a model run"], ["Agents", d.agents, "working at once, at most"]];
    if (n) rows.push(["Average answer", dur(mean("avg")), `${mean("turns_avg").toFixed(1)} turns of the loop`], ["Average cost", usd(mean("cost_avg")), "per request"]);
    $("stats").replaceChildren(...rows.map(([k, v, note]) => {
      const div = el("div"), dd = el("dd", "", String(v));
      dd.append(el("span", "d", note));
      div.append(el("dt", "", k), dd);
      return div;
    }));
    $("stats").hidden = false;
    $("n-handups").textContent = d.duress.handed_up ? `${plural(d.duress.handed_up, "request")} handed up in the last 24 hours, ${d.duress.trick || "none"} of them a trick.` : "";
    $("n-reflexes").textContent = d.reflexes.hits_24h ? `${plural(d.reflexes.hits_24h, "attack")} turned away this way in the last 24 hours.` : "";
    const c = d.budget.caps;
    $("n-budget").textContent = c?.usd_per_day ? `The site may spend ${usd(c.usd_per_day)} a day${c.visitor_usd_per_hour ? `, a visitor ${usd(c.visitor_usd_per_hour)} an hour` : ""}.` : "";
    $("ladder").replaceChildren(...d.alert.ladder.map((l) => {
      const li = el("li", `lv-${l.level}` + (l.level === d.alert.level ? " on" : ""));
      li.append(el("p", "lname", l.level === "attack" ? "Under attack" : l.level[0].toUpperCase() + l.level.slice(1)), el("p", "lmodel", l.models.length > 1 ? `${l.models.length} models, in turn` : model(l.model)), el("p", "lmeta", l.models.length > 1 ? l.models.map(model).join(", ") : `${l.effort} effort`));
      return li;
    }));
    $("ladder").hidden = false;
  }

  // Tabs that filter: [key, text] pairs. Redrawn on every pick, the focus kept.
  function tabs(into, options, at, pick) {
    const had = into.contains(document.activeElement);
    into.replaceChildren(...options.map(([k, text]) => {
      const b = el("button", "", text);
      b.type = "button";
      b.setAttribute("aria-pressed", String(k === at));
      b.addEventListener("click", () => pick(k));
      return b;
    }));
    if (had) into.querySelector("[aria-pressed=true]")?.focus();
  }

  let speedRoute = null;
  function speed(d) {
    const groups = d.bench.groups.filter((g) => g.n > 0);
    $("speed").hidden = !groups.length;
    if (!groups.length) return;
    tabs($("speed-tabs"), [[null, "All"], ...d.bench.routes.filter((r) => groups.some((g) => g.route === r.route)).map((r) => [r.route, named(r.route)])], speedRoute, (k) => ((speedRoute = k), speed(d)));
    const rows = groups.filter((g) => g.route === speedRoute).sort((a, b) => a.avg - b.avg);
    const max = Math.max(...rows.map((g) => g.avg));
    $("speed-sub").textContent = `the last ${dur(d.bench.range_s * 1000)}`;
    const head = el("tr");
    for (const [t, cls] of [["Model", ""], ["Average", "num"], ["Half within", "num"], ["Requests", "num n"], ["", "w"]]) {
      const th = el(t ? "th" : "td", cls, t);
      if (t) th.scope = "col";
      head.append(th);
    }
    const thead = el("thead"), tbody = el("tbody");
    thead.append(head);
    for (const g of rows) {
      const tr = el("tr"), w = el("td", "w"), bar = el("span", "bar"), i = el("i", "s-model");
      i.style.width = `${(g.avg / max) * 100}%`;
      bar.append(i);
      w.append(bar);
      tr.append(el("td", "model", model(g.model)), el("td", "num avg", dur(g.avg)), el("td", "num", dur(g.p50)), el("td", "num n", g.n.toLocaleString("en-US")), w);
      tbody.append(tr);
    }
    $("speed-table").replaceChildren(thead, tbody);
  }

  // ---------- past requests ----------
  const FIRST = 10;
  let runs = [], route = null, by = "", all = false, open = null, stop = () => {}, replaying = false, fresh = new Set();
  const took = (r) => r.queue_ms + (r.run_ms ?? 0);
  // What a run did, in order: its spans, without the slivers between two entries of the trace.
  const stepsOf = (r) => {
    const s = r.spans.filter((x) => x.k !== "model" || x.ms >= 5);
    const last = s.map((x) => x.k).lastIndexOf("model"), first = s.findIndex((x) => x.k === "model");
    return s.map((x, i) => ({
      ...x,
      text: x.k === "queue" ? "Waited for a free agent"
        : x.k === "calls" ? (x.calls.length === 1 ? "Called a tool" : `Called ${x.calls.length} tools`)
        : x.k === "mark" ? x.what[0].toUpperCase() + x.what.slice(1)
        : i === last ? (first === last ? "Read the request and wrote the response" : "Wrote the response")
        : i === first ? "Read the request and decided what to do"
        : "Read the results and decided what’s next",
    }));
  };
  function bar(steps, scale) {
    const b = el("span", "bar");
    b.append(...steps.map((s) => {
      const i = el("i", `s-${s.k}`);
      i.style.left = `${(s.at / scale) * 100}%`;
      i.style.width = `${(s.ms / scale) * 100}%`;
      return i;
    }));
    return b;
  }

  function detail(r) {
    const box = el("div", "run-d"), total = Math.max(1, took(r)), steps = stepsOf(r);
    const top = el("div", "run-top"), facts = el("p", "run-facts");
    const fact = (k, v) => {
      const s = el("span", "", `${k} `);
      s.append(el("b", "", v));
      facts.append(s);
    };
    fact("Request", r.route);
    if (r.status) fact("Status", String(r.status));
    if (r.turns) fact("Turns", String(r.turns));
    if (r.cost_usd != null) fact("Cost", usd(r.cost_usd));
    fact("When", new Date(r.created_at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }));
    const play = el("button", "btn", "Replay");
    play.type = "button";
    top.append(facts, play);
    const line = bar(steps, total), list = el("ol", "steps");
    const lit = (i) => {
      line.classList.toggle("lit", i >= 0);
      [...line.querySelectorAll("i")].forEach((n, j) => n.classList.toggle("on", j === i));
      [...list.children].forEach((n, j) => n.classList.toggle("on", j === i));
    };
    steps.forEach((s, i) => {
      const li = el("li"), n = el("span", `n s-${s.k}`, s.text);
      if (s.calls) for (const c of s.calls) n.append(el("span", "calls", `${c.name}${c.ns ? ` ${c.ns}` : ""}${c.err ? " (failed)" : ""}`));
      li.append(el("span", "t", dur(s.at)), n, el("span", "d", s.k === "mark" ? "" : dur(s.ms)));
      li.addEventListener("pointerenter", () => !playing && lit(i));
      li.addEventListener("pointerleave", () => !playing && lit(-1));
      list.append(li);
    });

    // Replay: the run again, at the speed it ran.
    let playing = false;
    const head = el("span", "head");
    const end = () => {
      if (!playing) return;
      playing = replaying = false;
      head.remove();
      list.classList.remove("playing");
      lit(-1);
      play.textContent = "Replay";
    };
    play.addEventListener("click", () => {
      if (playing) return end();
      stop();
      stop = end;
      playing = replaying = true;
      play.textContent = "Stop";
      line.append(head);
      list.classList.add("playing");
      const t0 = performance.now();
      let at = -1;
      const frame = (now) => {
        if (!playing || !box.isConnected) return end();
        const t = Math.max(0, now - t0);
        if (t >= total) return end();
        head.style.left = `${(t / total) * 100}%`;
        const i = steps.findLastIndex((s) => s.at <= t);
        if (i !== at) {
          lit((at = i));
          [...list.children].forEach((n, j) => n.classList.toggle("ahead", j > i));
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    box.append(top, line, list);
    return box;
  }

  function draw() {
    stop();
    const kinds = new Map(), models = new Map();
    for (const r of runs) {
      kinds.set(r.route, (kinds.get(r.route) ?? 0) + 1);
      models.set(r.model, model(r.model));
    }
    tabs($("runs-tabs"), [[null, "All"], ...[...kinds.keys()].map((k) => [k, named(k)])], route, (k) => ((route = k), (open = null), draw()));
    const options = [["", "Any"], ...[...models].sort((a, b) => a[1].localeCompare(b[1]))];
    if ($("runs-model").options.length !== options.length) $("runs-model").replaceChildren(...options.map(([v, t]) => new Option(t, v)));
    $("runs-model").value = by;
    const match = runs.filter((r) => (route === null || r.route === route) && (!by || r.model === by));
    const list = all ? match : match.slice(0, FIRST);
    const scale = Math.max(1, ...list.map(took));
    $("runs-list").replaceChildren(...list.map((r) => {
      const li = el("li"), b = el("button", "req"), id = `run-${r.ref}`;
      b.type = "button";
      b.setAttribute("aria-expanded", String(open === r.ref));
      b.setAttribute("aria-controls", id);
      const strip = bar(stepsOf(r), scale), go = el("span", "go", "›");
      strip.setAttribute("aria-hidden", "true");
      go.setAttribute("aria-hidden", "true");
      b.append(el("span", "what", named(r.route)), el("span", "who", Object.keys(r.models ?? {}).length > 1 && r.spans.some((s) => s.what?.startsWith("handed up")) ? `${model(r.model)}, handed up` : model(r.model)), el("span", "took", dur(took(r))), strip, go);
      b.addEventListener("click", () => {
        open = open === r.ref ? null : r.ref;
        draw();
        [...$("runs-list").querySelectorAll(".req")].find((n) => n.getAttribute("aria-controls") === id)?.focus({ preventScroll: true });
      });
      if (fresh.has(r.ref)) li.className = "new";
      li.append(b);
      if (open === r.ref) {
        const d = detail(r);
        d.id = id;
        li.append(d);
      }
      return li;
    }));
    $("runs-more").hidden = match.length <= FIRST;
    $("runs-more").textContent = all ? "Show fewer" : `Show all ${match.length}`;
    $("runs-empty").hidden = match.length > 0;
    $("runs-empty").textContent = runs.length ? "No request of this kind ran on that model." : "No requests yet.";
  }
  $("runs-model").addEventListener("change", (e) => ((by = e.target.value), (open = null), draw()));
  $("runs-more").addEventListener("click", () => ((all = !all), draw()));

  // ---------- where the snapshot comes from ----------
  const KEY = "landing.v1";
  const read = async (url) => {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const d = r.ok ? await r.json() : null;
      return Array.isArray(d?.runs) && d.bench ? d : null;
    } catch {
      return null;
    }
  };
  const kept = () => {
    try {
      return JSON.parse(localStorage.getItem(KEY));
    } catch {
      return null;
    }
  };
  let current = null, live = false;
  const usable = (d) => d.runs.filter((r) => Array.isArray(r.spans) && r.spans.length);
  function show(d) {
    const first = !current;
    current = d;
    if (first) {
      runs = usable(d);
      // One is open to begin with, so the page shows what a run looks like: an answer, if there is one.
      open = (runs.slice(0, FIRST).find((r) => r.route === "POST /api/quiz/answer") ?? runs[0])?.ref ?? null;
      draw();
    } else renew();
    stats(d);
    speed(d);
    age();
  }
  // New requests join the list, but never while someone is reading it: not under the pointer, not
  // with the focus in it, not during a replay. The one that is open stays until it is closed.
  let hover = false;
  $("runs").addEventListener("pointerenter", () => (hover = true));
  $("runs").addEventListener("pointerleave", () => ((hover = false), renew()));
  function renew() {
    if (!current || hover || replaying || $("runs").querySelector(":focus-visible")) return;
    const next = usable(current), had = new Set(runs.map((r) => r.ref));
    const kept = runs.find((r) => r.ref === open);
    if (kept && !next.some((r) => r.ref === open)) next.push(kept);
    if (next.length === runs.length && next.every((r) => had.has(r.ref))) return;
    fresh = new Set(next.filter((r) => !had.has(r.ref)).map((r) => r.ref));
    runs = next.sort((a, b) => b.created_at - a.created_at);
    draw();
    fresh = new Set();
  }
  function age() {
    if (!current) return;
    const ms = Date.now() - current.at;
    const [state, text] = live && (busy || current.frozen) ? ["frozen", `These numbers froze at ${clock(current.frozen ?? current.at)}. They’ll move again once there’s room to play.`]
      : live && ms < 90_000 ? ["live", "Live. These update as requests come in."]
      : ["saved", `Saved ${dur(ms)} ago. The live numbers can’t be reached right now.`];
    $("asof").dataset.state = state;
    if ($("asof-text").textContent !== text) $("asof-text").textContent = text;
    $("runs-sub").textContent = `the latest of each kind, ${plural(runs.length, "request")}`;
  }
  let next = 0, asking = false;
  async function refresh() {
    clearTimeout(next);
    if (asking) return;
    asking = true;
    const d = await read("/_ia/info/landing");
    asking = false;
    live = !!d;
    if (d) {
      if (!current || d.at !== current.at || d.frozen !== current.frozen) show(d);
      try {
        localStorage.setItem(KEY, JSON.stringify(d));
      } catch {
        /* private mode: the copy that ships with the page does */
      }
    } else if (!current) {
      const copies = [kept(), await read("/landing.json")].filter((x) => x?.at && Array.isArray(x.runs)).sort((a, b) => b.at - a.at);
      if (copies[0]) show(copies[0]);
      else $("runs-empty").textContent = $("asof-text").textContent = "The numbers couldn’t be loaded. Reload to try again.";
    }
    age();
    // Frozen, and this page has the frozen copy: nothing more to ask for until gate() hears it is over.
    if (busy && current?.frozen) return;
    // The CDN hands out the copy it has while it fetches a new one, so an old one is asked again soon.
    const old = d && !d.frozen && Date.now() - d.at > 60_000;
    next = setTimeout(() => !document.hidden && refresh(), old ? 3000 : 12_000 + Math.random() * 6000);
  }
  setInterval(age, 10_000);
  check();
  refresh();
})();
