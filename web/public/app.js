// Assay Office front end. Every string from a coin (name, ticker, facts) is untrusted: it goes in with textContent,
// never innerHTML. Polls the Worker's /api while the tab is visible. Charts are SVG built here and styled by app.css
// (the CSP allows no inline style attributes; setting element.style from script is fine).
"use strict";
const $ = (s, root = document) => root.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v; else if (k === "text") e.textContent = v; else e.setAttribute(k, v);
  }
  for (const k of kids) if (k != null && k !== false) e.append(k);
  return e;
};
const sv = (tag, attrs = {}, ...kids) => {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) { if (v == null || v === false) continue; if (k === "text") e.textContent = v; else e.setAttribute(k, String(v)); }
  for (const k of kids) if (k != null && k !== false) e.append(k);
  return e;
};
const tip = (text) => sv("title", { text });
const api = async (p) => {
  const r = await fetch(`/api/${p}`);
  if (!r.ok) { const e = new Error(`${p}: ${r.status}`); e.status = r.status; throw e; }
  return r.json();
};
const n0 = (x) => Number(x).toLocaleString("en-US");
const pct = (x) => (x == null ? "—" : `${(x * 100).toFixed(x < 0.1 && x > 0 ? 1 : 0)}%`);
const pct1 = (x) => (x == null ? "—" : `${(x * 100).toFixed(1)}%`);
const clock = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); if (s < 60) return `${Math.max(0, s)}s ago`; if (s < 3600) return `${Math.floor(s / 60)}m ago`; if (s < 86400) return `${Math.floor(s / 3600)}h ago`; return `${Math.floor(s / 86400)}d ago`; };
const ticker = (s) => (s?.startsWith("$") ? s : `$${s ?? "?"}`);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayUTC = (ms) => { const d = new Date(ms); return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`; };
const whenUTC = (ms) => { const d = new Date(ms); return `${dayUTC(ms)}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`; };
const short = (m) => `${m.slice(0, 4)}…${m.slice(-5)}`;
const DAY = 86_400_000;
const RECORD_START = Date.UTC(2026, 10, 4, 6, 20);   // the silent run's first launch
// A mint on its own, or inside a pump.fun / Solscan link.
const MINT_IN = /(?:^|[^1-9A-HJ-NP-Za-km-z])([1-9A-HJ-NP-Za-km-z]{32,44})(?![1-9A-HJ-NP-Za-km-z])/;
const mintIn = (s) => MINT_IN.exec(String(s ?? "").trim())?.[1] ?? null;

// Each check, as [when it passes, when it fails, when it couldn't be checked].
const CHECK = {
  dev_buy: ["Dev bought 5% or less", "Dev bought over 5%", "Dev buy not read"],
  dev_holding: ["Dev kept half their buy or more", "Dev sold over half their buy", "Dev holding not read"],
  no_bundle: ["No bundle among first buyers", "Bundle among first buyers", "Bundles not checked"],
  no_known_actors: ["No known insiders", "Known disperser wallets", "Insiders not checked"],
  clean_creator: ["Not a serial creator", "Serial creator", "Creator not checked"],
  original: ["Original coin", "Copy of an earlier coin", "Originality not checked"],
  telegram: ["Telegram link works", "Telegram link broken", "Telegram link not checked"],
  honest_config: ["Fee promise kept", "Fee promise not kept", "Fee promise not checked"],
};
const checkName = (c, result) => (CHECK[c] ? CHECK[c][result === "fail" ? 1 : result === "unknown" ? 2 : 0] : c);
const VERDICT = { pure: "Pure", impure: "Not pure", dead: "Dead", not_alive: "Too few buyers" };
const pill = (kind, text) => el("span", { class: `pill ${kind}`, text });
const tiles = (root, rows) => root.replaceChildren(...rows.map(([k, v, sub, cls]) =>
  el("div", { class: "stat" }, el("span", { class: "k", text: k }), el("span", { class: cls ? `v ${cls}` : "v", text: v }), el("span", { class: "s", text: sub }))));

// ── header: the dot, the phone menu, the lookup box ──────────────────────────────────────────────────────────────────
// "feed paused" means the silent run itself hasn't reported for 2.5 minutes; "site offline" means this page couldn't
// reach the API twice in a row. One failed request changes nothing.
let lastMetric = null, failures = 0;
function paintLive() {
  const live = $("#live");
  if (!live) return;
  const [cls, text] = failures >= 2 ? ["off", "site offline"] : lastMetric == null ? ["", "connecting"] : Date.now() - lastMetric < 150_000 ? ["on", "live"] : ["off", "feed paused"];
  live.className = `live ${cls}`;
  live.lastElementChild.textContent = text;
  live.title = `Feed status: ${text}`;
}
function setLive(s) {
  if (s?.health?.lastMetric) { lastMetric = s.health.lastMetric; failures = 0; } else failures++;
  paintLive();
}
setInterval(paintLive, 10_000);

const menu = $("button.menu"), nav = $("#nav");
menu?.addEventListener("click", () => { const open = nav.classList.toggle("open"); menu.setAttribute("aria-expanded", String(open)); });
for (const f of document.querySelectorAll("form[data-go]")) {
  const input = f.elements.q;
  input.addEventListener("input", () => input.setCustomValidity(""));
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    const m = mintIn(input.value);
    if (!m) { input.setCustomValidity("Paste a coin’s mint address, or its pump.fun link."); input.reportValidity(); return; }
    location.href = `/c/${m}`;
  });
}

// ── charts ───────────────────────────────────────────────────────────────────────────────────────────────────────────
// A bar with a rounded top, standing on the baseline.
const barPath = (x, w, top, base) => { const r = Math.min(3, w / 2, base - top); return `M${x},${base}V${top + r}a${r},${r} 0 0 1 ${r},${-r}H${x + w - r}a${r},${r} 0 0 1 ${r},${r}V${base}Z`; };
const niceStep = (max, lines) => { for (const m of [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000]) if (max / m <= lines) return m; return 10 ** Math.ceil(Math.log10(max)); };

// Launches with one picture, per UTC day, from its first launch to today (days with none included).
function dayBars(perDay, { axis = false, room = 490 } = {}) {
  const days = perDay.map(([d, n]) => [d, n]);
  const today = Math.floor(Date.now() / DAY) * DAY;
  for (let d = (days.at(-1)?.[0] ?? today) + DAY; d <= today; d += DAY) days.push([d, 0]);
  const max = Math.max(1, ...days.map((d) => d[1]));
  const W = axis ? Math.round(Math.max(280, Math.min(490, room))) : 300, H = axis ? 112 : 44, left = axis ? 34 : 0, top = axis ? 6 : 0, base = axis ? H - 20 : H;
  const step = niceStep(max, 3), top_ = axis ? Math.ceil(max / step) * step : max;
  const y = (n) => base - (n / top_) * (base - top);
  const slot = (W - left) / days.length, bw = Math.max(1, slot - Math.min(2, slot * 0.25));
  const busiest = days.reduce((a, b) => (b[1] > a[1] ? b : a));
  const low = Math.min(...days.map((d) => d[1]));
  const svg = sv("svg", { class: "bars", viewBox: `0 0 ${W} ${H}`, role: "img",
    "aria-label": `Launches with this picture per day, ${dayUTC(days[0][0])} to ${dayUTC(days.at(-1)[0])}: between ${n0(low)} and ${n0(max)} a day` });
  if (axis) {
    for (let t = 0; t <= top_; t += step) svg.append(sv("line", { x1: left, x2: W, y1: y(t), y2: y(t) }), sv("text", { x: left - 6, y: y(t) + 4, "text-anchor": "end", text: n0(t) }));
    svg.append(sv("text", { x: left, y: H - 4, text: dayUTC(days[0][0]) }), sv("text", { x: W, y: H - 4, "text-anchor": "end", text: dayUTC(days.at(-1)[0]) }));
  }
  days.forEach(([d, n], i) => {
    const x = left + i * slot + (slot - bw) / 2;
    svg.append(sv("g", {}, tip(`${dayUTC(d)}: ${n0(n)} ${n === 1 ? "launch" : "launches"}`),
      sv("rect", { class: "hit", x: left + i * slot, y: top, width: slot, height: base - top }),
      sv("path", { class: n ? "bar" : "bar zero", d: barPath(x, bw, n ? Math.min(y(n), base - 2) : base - 2, base) })));
  });
  const cap = el("span", { class: "small chart-cap", text: `Launches with this picture per day, ${dayUTC(days[0][0])} to ${dayUTC(days.at(-1)[0])}. Busiest: ${n0(busiest[1])}, on ${dayUTC(busiest[0])}.` });
  return [svg, cap];
}

// Two dots with their 95% ranges on a 0–15% axis: passed (filled gold) over failed (hollow), against all coins (dashed).
const DOT_W = 380, DOT_DOM = 0.15, dotX = (r) => +((Math.min(r, DOT_DOM) / DOT_DOM) * (DOT_W - 16) + 8).toFixed(1);
function dots(a, f, la, lf, ref) {
  const s = sv("svg", { class: "dots", viewBox: `0 0 ${DOT_W} 50`, role: "img", "aria-label": `Graduated: ${la} ${pct1(a.rate)}, ${lf} ${pct1(f.rate)}` },
    sv("line", { class: "ref", x1: dotX(ref), x2: dotX(ref), y1: 2, y2: 48 }));
  for (const [g, y, k, lab] of [[a, 16, "a", la], [f, 34, "f", lf]]) {
    if (!g?.ci95) continue;
    const lo = dotX(g.ci95.lo), hi = dotX(g.ci95.hi);
    s.append(sv("g", {}, tip(`${lab}: ${pct1(g.rate)} graduated (${n0(g.graduated)} of ${n0(g.n)}), 95% range ${pct1(g.ci95.lo)}–${pct1(g.ci95.hi)}`),
      sv("rect", { class: "hit", x: lo - 6, y: y - 9, width: hi - lo + 12, height: 18 }),
      sv("line", { class: `ci-${k}`, x1: lo, x2: hi, y1: y, y2: y }),
      sv("circle", { class: `dot-${k}`, cx: dotX(g.rate), cy: y, r: k === "a" ? 5.5 : 5 })));
  }
  return s;
}
const dotAxis = () => sv("svg", { class: "ticks", viewBox: `0 0 ${DOT_W} 18`, "aria-hidden": "true" },
  ...[0, 0.05, 0.1, 0.15].map((t) => sv("text", { x: dotX(t), y: 13, "text-anchor": "middle", text: `${Math.round(t * 100)}%` })));

// ── the scorecard (a static file, made by scripts/scorecard.ts) ─────────────────────────────────────────────────────
let scP = null;
const scorecard = () => (scP ??= fetch("/scorecard.json").then((r) => { if (!r.ok) throw new Error(`scorecard: ${r.status}`); return r.json(); }).catch((e) => { scP = null; throw e; }));
const ROWS = [
  ["clean_creator", "Fewer than three other launches by this wallet, or the wallet that signed, in the 24 hours before."],
  ["telegram", null],
  ["dev_holding", "Recorded only when it fails, so “not failed” also counts coins whose dev bought nothing."],
  ["dev_buy", "Of the supply, in the launch transaction."],
  ["original", "No earlier launch with the same picture or metadata, and none with the same name or ticker in the day before."],
  ["no_bundle", "No group of first buyers funded together."],
  ["no_known_actors", "No disperser wallet from our list among the first buyers."],
];
const sides = (c) => ({ a: c.compare === "pass" ? c.pass : c.notFailed, f: c.fail, la: c.compare === "pass" ? "passed" : "not failed" });
const overlap = (x, y) => x && y && x.lo <= y.hi && y.lo <= x.hi;
// coins with real buyers left out: launched in a dark hour, or their verdict written before the feed reached them or late
const leftOut = (sc) => sc.darkCoinsLeftOut + (sc.feedGapsLeftOut?.alive ?? 0);
const darkSpans = (sc) => sc.darkHoursLeftOut.map(([a, b]) => [Date.parse(a), Date.parse(b)]).sort((x, y) => (y[1] - y[0]) - (x[1] - x[0]));
// What the last data build knows (/data/manifest.json): its files, and the gaps in our trade feed. Dark hours (down or
// mostly down) go by launch hour, the scorecard's rule; short stalls the hourly rule can't catch go by when the verdict
// was written.
let manP = null;
const manifest = () => (manP ??= fetch("/data/manifest.json").then((r) => { if (!r.ok) throw new Error(`manifest: ${r.status}`); return r.json(); }).catch((e) => { manP = null; throw e; }));
const gapsOf = (m) => ({ dark: m.gaps.dark.map(([a, b]) => [Date.parse(a), Date.parse(b)]), stalls: m.gaps.stalls.map((x) => ({ ...x, from: Date.parse(x.from), to: Date.parse(x.to) })) });
const allRead = (x) => (x.dead === x.coins ? `all ${n0(x.coins)} coins` : `${n0(x.dead)} of ${n0(x.coins)} coins`);
function gapNote(launched, judged, g) {
  const s = g.stalls.find((x) => judged >= x.from && judged < x.to);
  if (s) return `Judged during a stall in our trade feed (${s.when}, ${s.why}): ${allRead(s)} judged then read dead, so this verdict may be wrong.`;
  const h = Math.floor(launched / 3_600_000) * 3_600_000, d = g.dark.find(([a, b]) => h >= a && h < b);
  return d ? `Launched while our trade feed was down or mostly down (${whenUTC(d[0])} to ${whenUTC(d[1])}): its trades may not have been seen, so this verdict may be wrong.` : null;
}
const vsCall = (sc) => (overlap(sc.posted.broke5Ci, sc.control.broke5Ci) && overlap(sc.posted.graduation.ci95, sc.control.graduation.ci95) ? "Too few to call yet" : "The ranges have parted");

function renderRecord(sc) {
  const from = Date.parse(sc.window.from), to = Date.parse(sc.window.to);
  const ranked = ROWS.map(([k]) => [k, sc.byCheck[k]]).filter(([, c]) => c?.lift).sort((x, y) => y[1].lift - x[1].lift);
  const [bestK, best] = ranked[0];
  tiles($("#record"), [
    ["Judged at 0:30", n0(sc.judged), `launches, ${dayUTC(from)} – ${dayUTC(to)}`],
    ["Scored", n0(sc.population), "ten or more independent buyers at 0:30"],
    ["Graduated", pct1(sc.overall.rate), `${n0(sc.overall.graduated)} finished their bonding curve`],
    ["Strongest signal", `${best.lift.toFixed(1)}×`, bestK === "clean_creator" ? "when the creator wasn’t launching in bulk" : `when “${checkName(bestK, "pass")}” held`, "gold"],
  ]);
  const dark = darkSpans(sc);
  $("#record-window").textContent = `Scored from the chain on ${dayUTC(Date.parse(sc.made))}. Our trade feed was down from ${whenUTC(dark[0][0])} to ${whenUTC(dark[0][1])}, and for ${dark.length - 1} shorter gaps; coins judged then aren’t scored.`;
  $("#ratios").replaceChildren(...ranked.map(([k, c]) => {
    const { a, f, la } = sides(c);
    const w = Math.min(1, Math.abs(Math.log2(c.lift)) / 2) * 50;   // the track runs ¼× … 4×, two doublings each way
    const bar = el("i", { class: c.lift < 1 ? "under" : null });
    bar.style.left = `${c.lift < 1 ? 50 - w : 50}%`; bar.style.width = `${w}%`;
    const label = checkName(k, "pass");
    const says = `${label}: ${pct1(a.rate)} graduated when ${la} (${n0(a.n)} coins), ${pct1(f.rate)} when failed (${n0(f.n)} coins). ${c.lift.toFixed(1)}× as often.`;
    return el("div", { class: "ratio", title: says },
      el("span", {}, label, f.n < 100 ? el("span", { class: "small", text: ` (${n0(f.n)} failed)` }) : null),
      el("span", { class: "track", role: "img", "aria-label": says }, bar),
      el("span", { class: "n", text: `${c.lift.toFixed(1)}×` }));
  }));
  const back = (k) => (sc.byCheck[k]?.lift ?? 1) < 0.8;
  $("#ratios-note").textContent = back("no_bundle") && back("no_known_actors")
    ? "Two checks run backwards: coins with a bundle or known insiders among the first buyers graduated more often. Graduating and being safe to hold are different things."
    : back("no_known_actors") ? "Known insiders run backwards: they push coins over the line. Graduating and being safe to hold are different things." : "Graduating and being safe to hold are different things.";
  const og = sc.byCheck.original;
  if (og?.pass && og.fail) {
    $("#fx-k").textContent = `Copies graduate · ${dayUTC(from)} – ${dayUTC(to)}`;
    $("#fx-v").textContent = pct1(og.fail.rate);
    $("#fx-t").textContent = `of copies with real buyers at 0:30 graduated, against ${pct1(og.pass.rate)} of originals${Math.abs(og.lift - 1) < 0.2 ? ": about the same" : ""}. A copy reuses an earlier launch’s picture or metadata, or a name or ticker from the day before.`;
  }
  $("#vs").replaceChildren(el("span", { class: "kicker quiet", text: "Posted vs held back" }), el("span", { class: "serif", text: vsCall(sc) }),
    el("span", { class: "small", text: `${n0(sc.posted.n)} posted, ${n0(sc.control.n)} held back. One pure coin in ${Math.round(1 / sc.controlShare)} is held back at random, so the posts have something to be measured against.` }));
}

function renderScorecard(sc) {
  const from = Date.parse(sc.window.from), to = Date.parse(sc.window.to);
  $("#sc-kicker").textContent = `Scorecard · coins launched ${dayUTC(from)} – ${dayUTC(to)} · made ${dayUTC(Date.parse(sc.made))}`;
  const o = sc.overall;
  tiles($("#sc-tiles"), [
    ["Judged at 0:30", n0(sc.judged), `${dayUTC(from)} – ${dayUTC(to)}`],
    ["With real buyers", n0(sc.population), "the coins scored here"],
    ["Graduated", pct1(o.rate), `${n0(o.graduated)} coins · range ${(o.ci95.lo * 100).toFixed(1)}–${pct1(o.ci95.hi)}`],
    ["Left out", n0(leftOut(sc)), "coins with real buyers, judged while our trade feed was down or behind"],
  ]);
  $("#sc-ref").textContent = `all coins, ${pct1(o.rate)}`;
  $("#sc-axis").append(dotAxis());
  const ratioCls = (l) => (l == null ? "none" : l >= 1.25 ? "up" : l > 0.8 ? "flat" : "down");
  const rows = ROWS.map(([k, desc]) => {
    const c = sc.byCheck[k]; if (!c) return null;
    const { a, f, la } = sides(c);
    const note = c.lift > 0.8 && c.lift < 1.25 ? "No real difference." : k === "no_known_actors" && c.lift < 1 ? "Insiders push coins over the line." : null;
    return el("tr", {},
      el("td", {}, el("span", { class: "k", text: checkName(k, "pass") }), el("span", { class: "d", text: desc ?? `Only coins that list a Telegram. ${n0(f.n)} failed, so its range is wide.` }), note ? el("span", { class: "d note", text: note }) : null),
      el("td", { class: "num pass-n", "data-k": la }, pct1(a.rate), el("span", { class: "d", text: `${n0(a.n)} coins` })),
      el("td", { class: "num fail-n", "data-k": "failed" }, pct1(f.rate), el("span", { class: "d", text: `${n0(f.n)} coins` })),
      el("td", { class: `num ratio-n ${ratioCls(c.lift)}`, text: c.lift == null ? "—" : `${c.lift.toFixed(1)}×` }),
      el("td", { class: "plot" }, dots(a, f, la, "failed", o.rate)));
  });
  const hc = sc.byCheck.honest_config;
  if (hc) rows.push(el("tr", {},
    el("td", {}, el("span", { class: "k", text: "Fee promise kept" }), el("span", { class: "d", text: "Only coins that promise holder rewards." })),
    el("td", { class: "num pass-n", "data-k": "passed" }, `${n0(hc.pass.graduated)} of ${n0(hc.pass.n)}`),
    el("td", { class: "num fail-n", "data-k": "failed" }, `${n0(hc.fail.graduated)} of ${n0(hc.fail.n)}`),
    el("td", { class: "num ratio-n none", text: "—" }),
    el("td", { class: "plot" }, el("span", { class: "small", text: `Too few to call: ${n0(hc.pass.n + hc.fail.n)} coins.` }))));
  const p = sc.pure, np = sc.notPure;
  const tooFew = p.ci95 && p.ci95.lo <= o.rate && o.rate <= p.ci95.hi;
  rows.push(el("tr", { class: "pure-row" },
    el("td", {}, el("span", { class: "k", text: "Pure: every check passed" }), el("span", { class: "d", text: "What the channel posted until 27 December 2026." }), tooFew ? el("span", { class: "d note", text: `Too few to call: ${n0(p.n)} coins.` }) : null),
    el("td", { class: "num pass-n", "data-k": "pure" }, pct1(p.rate), el("span", { class: "d", text: `${n0(p.n)} coins` })),
    el("td", { class: "num fail-n", "data-k": "not pure" }, pct1(np.rate), el("span", { class: "d", text: `${n0(np.n)} coins` })),
    el("td", { class: `num ratio-n ${ratioCls(sc.pureLift)}`, text: `${sc.pureLift.toFixed(1)}×` }),
    el("td", { class: "plot" }, dots(p, np, "pure", "not pure", o.rate))));
  $("#sc-rows").replaceChildren(...rows.filter(Boolean));

  // The callout, from the same file. Splits before and after 24 Nov aren't in it: they carry data-made and show only
  // beside the scorecard they were measured on.
  for (const x of document.querySelectorAll("[data-made]")) x.hidden = x.dataset.made !== sc.made;
  const cc = sc.byCheck.clean_creator?.lift, dh = sc.byCheck.dev_holding?.lift, ka = sc.byCheck.no_known_actors?.lift;
  if (cc != null && dh != null && Math.min(cc, dh) >= 1.25) {
    const [lo, hi] = [Math.min(cc, dh).toFixed(1), Math.max(cc, dh).toFixed(1)];
    $("#co-who").replaceChildren("Coins from creators who weren’t launching in bulk, and coins whose dev kept half their buy or more, graduated ", el("b", { text: lo === hi ? `${hi} times` : `${lo} to ${hi} times` }), " as often as coins that failed those checks. With thousands of coins on each side, those two carry the signal.");
  } else $("#callout").hidden = true;
  const split = $("#co-ins [data-made]");
  if (ka != null && ka < 0.8) $("#co-ins").replaceChildren("Coins with known insiders among the first buyers graduated ", el("b", { text: `${(1 / ka).toFixed(1)} times` }), " as often as coins without", ...(split ? [split] : []), ". Insiders push coins over the line, which is why graduating isn’t the same as safe.");
  else $("#co-ins").hidden = true;
  $("#co-pure").textContent = `All checks together, the pure verdict, ${tooFew ? "made no measurable difference yet" : sc.pureLift >= 1 ? "graduated more often" : "graduated less often"}: ${pct1(p.rate)} of ${n0(p.n)} coins against ${pct1(np.rate)} for the rest.`;
  $("#weekly-sub").textContent = `Share that had graduated by ${dayUTC(Date.parse(sc.made))}, when the chain was read, by the week a coin launched (weeks start Monday, UTC). Earlier weeks had longer to graduate.`;

  $("#sc-weeks").replaceChildren(weeks(sc, $("#sc-weeks").clientWidth));
  const po = sc.posted, co = sc.control, b5p = po.broke5 / po.n, b5c = co.broke5 / co.n;
  $("#posted").textContent = vsCall(sc);
  $("#vs-sub").textContent = `One pure coin in ${Math.round(1 / sc.controlShare)} is held back at random, so the posts have something to be measured against. ${n0(po.n)} posted, ${n0(co.n)} held back.`;
  $("#iv-broke-t").textContent = `posted ${Math.round(b5p * 100)}% · held back ${Math.round(b5c * 100)}%`;
  $("#iv-grad-t").textContent = `posted ${pct1(po.graduation.rate)} (${n0(po.graduation.graduated)} of ${n0(po.graduation.n)}) · held back ${pct1(co.graduation.rate)} (${n0(co.graduation.graduated)} of ${n0(co.graduation.n)})`;
  const r0 = (x) => `${Math.round(x * 100)}%`;
  $("#iv-broke").replaceChildren(ivals([
    ["posted", b5p, po.broke5Ci, `Posted: ${po.broke5} of ${po.n} broke within 5:00 (${r0(b5p)}), 95% range ${r0(po.broke5Ci.lo)}–${r0(po.broke5Ci.hi)}`],
    ["held", b5c, co.broke5Ci, `Held back: ${co.broke5} of ${co.n} broke within 5:00 (${r0(b5c)}), 95% range ${r0(co.broke5Ci.lo)}–${r0(co.broke5Ci.hi)}`],
  ], 1, [0, 0.5, 1], "Share that broke within five minutes: posted against held back", $("#iv-broke").clientWidth));
  const g = (x, who) => `${who}: ${x.graduated} of ${x.n} graduated (${pct1(x.rate)}), 95% range ${pct1(x.ci95.lo)}–${pct1(x.ci95.hi)}`;
  $("#iv-grad").replaceChildren(ivals([
    ["posted", po.graduation.rate, po.graduation.ci95, g(po.graduation, "Posted")],
    ["held", co.graduation.rate, co.graduation.ci95, g(co.graduation, "Held back")],
  ], 0.3, [0, 0.1, 0.2, 0.3], "Share that graduated: posted against held back", $("#iv-grad").clientWidth));
  $("#vs-note").textContent = vsCall(sc) === "Too few to call yet" ? "The ranges overlap. We’ll say more once a few hundred more pure coins are in." : "";
  const dark = darkSpans(sc);
  const behind = sc.feedGapsLeftOut ? sc.feedGapsLeftOut.before_feed + sc.feedGapsLeftOut.no_feed + sc.feedGapsLeftOut.judged_late : 0;
  $("#dark-text").textContent = `${dark.length} gaps${behind ? ` and ${n0(behind)} verdicts the feed couldn’t support (it hadn’t reached the coin yet, never did, or ran far behind)` : ""}: ${n0(leftOut(sc))} coins with real buyers left out. The long gap ran from ${whenUTC(dark[0][0])} to ${whenUTC(dark[0][1])}, when every coin looked dead.`;
}

// Share graduated by launch week; a week the feed missed entirely is hatched, part-weeks are lighter.
function weeks(sc, room = 640) {
  const wk = sc.weekly, from = Date.parse(sc.window.from), to = Date.parse(sc.window.to);
  const BW = Math.round(Math.max(300, Math.min(640, room))), narrow = BW < 480, BH = 220, top = 24, base = BH - 30, left = narrow ? 34 : 40;
  const maxr = Math.max(0.1, Math.ceil(Math.max(...wk.map((w) => w.rate ?? 0)) * 20) / 20);
  const y = (r) => base - (r / maxr) * (base - top);
  const slot = (BW - left) / wk.length, bw = Math.min(44, slot * 0.6);
  const svg = sv("svg", { class: "weeks", viewBox: `0 0 ${BW} ${BH}`, role: "img", "aria-label": "Share of coins that graduated, by launch week" },
    sv("defs", {}, sv("pattern", { id: "hatch", width: 6, height: 6, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" }, sv("line", { class: "hatch-l", x1: 0, y1: 0, x2: 0, y2: 6 }))));
  for (let t = 0; t <= maxr + 1e-9; t += 0.05) svg.append(sv("line", { class: "grid-l", x1: left, x2: BW, y1: y(t), y2: y(t) }), sv("text", { class: "ax", x: left - 8, y: y(t) + 4, "text-anchor": "end", text: `${Math.round(t * 100)}%` }));
  wk.forEach((w, i) => {
    const cx = left + slot * i + slot / 2, start = Date.parse(`${w.week}T00:00Z`), end = start + 7 * DAY;
    const fed = (Math.min(end, to) - Math.max(start, from)) / 3_600_000 - w.darkHours;
    const lab = dayUTC(start), last = i === wk.length - 1;
    const shortLab = !narrow || i === 0 || last || new Date(start).getUTCMonth() !== new Date(start - 7 * DAY).getUTCMonth() ? lab : String(new Date(start).getUTCDate());
    if (w.rate == null) {
      svg.append(sv("g", {}, tip(`Week of ${lab}: trade feed down all week, nothing to score`),
        sv("rect", { x: cx - bw / 2, y: top, width: bw, height: base - top, fill: "url(#hatch)", rx: 4 }),
        sv("text", { class: "sub-l", x: cx, y: top + (base - top) / 2, "text-anchor": "middle", text: "feed" }),
        sv("text", { class: "sub-l", x: cx, y: top + (base - top) / 2 + 14, "text-anchor": "middle", text: "down" })));
    } else {
      const part = end > to || fed < 48;
      svg.append(sv("g", {}, tip(`Week of ${lab}: ${pct1(w.rate)} graduated (${n0(w.graduated)} of ${n0(w.n)}), 95% range ${pct1(w.ci95.lo)}–${pct1(w.ci95.hi)}`),
        sv("rect", { class: "hit", x: cx - bw / 2 - 8, y: top, width: bw + 16, height: base - top, fill: "transparent" }),
        sv("path", { class: part ? "bar part" : "bar", d: barPath(cx - bw / 2, bw, y(w.rate), base) }),
        sv("text", { class: "val", x: cx, y: y(w.rate) - 8, "text-anchor": "middle", text: pct1(w.rate) })));
    }
    const days = Math.max(1, Math.round(fed / 24));
    const sub = w.rate == null ? "" : end > to ? `to ${dayUTC(to)}` : fed < 48 ? `${days} day${days > 1 ? "s" : ""}${narrow ? "" : " only"}` : narrow ? `${(w.n / 1000).toFixed(1)}K` : `${n0(w.n)} coins`;
    const lx = narrow && last ? BW - 1 : cx, anchor = narrow && last ? "end" : "middle";
    svg.append(sv("text", { class: "lab", x: lx, y: base + 16, "text-anchor": anchor, text: shortLab }), sv("text", { class: "sub-l", x: lx, y: base + 29, "text-anchor": anchor, text: sub }));
  });
  return svg;
}

// Posted against held back: a dot and its 95% range per group.
function ivals(rows, dom, ticks, label, room = 460) {
  const PW = Math.round(Math.max(280, Math.min(460, room))), H = 30 + 34 * rows.length, X = (r) => +((r / dom) * (PW - 24) + 12).toFixed(1);
  const svg = sv("svg", { class: "ivals", viewBox: `0 0 ${PW} ${H}`, role: "img", "aria-label": label });
  for (const t of ticks) svg.append(sv("line", { class: "grid-l", x1: X(t), x2: X(t), y1: 4, y2: 10 + 34 * rows.length }), sv("text", { class: "ax", x: X(t), y: 24 + 34 * rows.length, "text-anchor": "middle", text: `${Math.round(t * 100)}%` }));
  rows.forEach(([cls, r, ci, says], i) => {
    const y = 18 + 34 * i;
    svg.append(sv("g", {}, tip(says), sv("rect", { class: "hit", x: X(ci.lo) - 6, y: y - 10, width: X(ci.hi) - X(ci.lo) + 12, height: 20 }),
      sv("line", { class: `ci ${cls}`, x1: X(ci.lo), x2: X(ci.hi), y1: y, y2: y }), sv("circle", { class: cls, cx: X(r), cy: y, r: 5.5 })));
  });
  return svg;
}

// ── a coin, as the lookup card (landing) or the coin page ─────────────────────────────────────────────────────────────
function verdictOf(c) {
  const ch = c.check;
  if (!ch) return { kind: "dead", text: "Not judged yet", line: "Launched less than thirty seconds ago." };
  if (ch.dead) return { kind: "dead", text: "Dead at 0:30", line: ch.reason === "mc" ? `Market cap about $${Math.round(ch.mcUsd).toLocaleString("en-US")} at 0:30: still at, or back at, the bonding curve’s floor. Not checked further.` : `${ch.buyers ?? 0} outside ${ch.buyers === 1 ? "buyer" : "buyers"} at 0:30. Fewer than three: not checked further.` };
  const list = ch.checks ?? [], fails = list.filter((x) => x.result === "fail").length, unknown = list.filter((x) => x.result === "unknown").length;
  const passed = list.length - fails - unknown, unread = unknown ? `, ${unknown} couldn’t be checked` : "";
  if (ch.pure) return { kind: "pure", text: "Pure", line: unknown ? `${passed} of ${list.length} checks passed at 0:30${unread}; none failed.` : `All ${list.length} checks passed at 0:30.` };
  if (fails) return { kind: "impure", text: `Not pure · ${fails} of ${list.length} failed`, line: `${fails} of ${list.length} checks failed at 0:30${unread}.` };
  if (ch.alive === false && ch.pure !== false) return { kind: "not_alive", text: "Too few buyers", line: `${ch.independent ?? 0} independent buyers at 0:30: too few to call it alive.` };
  return { kind: "impure", text: "Not pure", line: "Its picture and metadata couldn’t be read at 0:30, so it couldn’t be checked for copies. Unchecked isn’t pure." };
}
const order = { fail: 0, unknown: 1, pass: 2 };
function checkItems(c) {
  const ch = c.check;
  if (!ch) return [el("li", { class: "empty", text: "Not judged: launched less than thirty seconds ago." })];
  if (ch.dead) return [el("li", {}, el("span", { class: "mark unknown", text: "dead" }), el("span", { text: verdictOf(c).line }))];
  return [...(ch.checks ?? [])].sort((x, y) => (order[x.result] ?? 1) - (order[y.result] ?? 1)).map((x) =>
    el("li", {}, el("span", { class: `mark ${x.result}`, text: x.result }), el("span", {}, el("span", { class: "what", text: checkName(x.check, x.result) }), el("span", { class: "fact-t", text: x.fact }))));
}

function seenParts(c, big, room) {
  const kids = [el("span", { class: "kicker", text: "First seen" })], cp = c.copies, l = c.launch;
  if (!cp) return [...kids, el("p", { text: "We couldn’t read this coin’s picture, so it can’t be matched to earlier launches." })];
  const f = cp.first, title = (text) => el(big ? "h2" : "span", { class: big ? null : "serif", text });
  const firstLine = el("span", { class: "mint" }, el("a", { href: `/c/${f.mint}`, text: ticker(f.symbol) }), ` · ${short(f.mint)} · ${whenUTC(f.at)}`);
  if (cp.isFirst) kids.push(el("div", { class: "who" }, title("The first we saw with this picture"), firstLine));
  else {
    const gap = l.seen_ms - f.at, d = Math.floor(gap / DAY), h = Math.floor(gap / 3_600_000), m = Math.floor(gap / 60_000), s = Math.max(1, Math.round(gap / 1000));
    const unit = (n, one) => `${n} ${one}${n === 1 ? "" : "s"} earlier`;
    const earlier = d >= 1 ? unit(d, "day") : h >= 1 ? unit(h, "hour") : m >= 1 ? unit(m, "minute") : unit(s, "second");
    kids.push(el("div", { class: "who" }, title(`${f.name || ticker(f.symbol)}, ${earlier}`), firstLine));
  }
  kids.push(cp.launches > 1
    ? el("p", {}, `${cp.isFirst ? "Its" : "The same"} picture has been launched `, el("b", { text: `${n0(cp.launches)} times` }), " in all, by ", el("b", { text: `${n0(cp.creators)} ${cp.creators === 1 ? "creator" : "creators"}` }), ".")
    : el("p", { text: "No other launch on our record has used its picture." }));
  if (cp.launches > 1) kids.push(...dayBars(cp.perDay, { axis: big, room }));
  if (f.at < RECORD_START + DAY) kids.push(el("p", { class: "notice", text: "Our record starts 4 Nov, 06:20 UTC. If this picture was launched before then, we can’t see it." }));
  if (big && !cp.isFirst) kids.push(el("a", { class: "more", href: `/c/${f.mint}`, text: "Open the first one →" }));
  return kids;
}

function endedParts(c, big) {
  const o = c.outcome ?? { state: "unread", readMs: null }, l = c.launch, due = l.seen_ms + 3 * DAY;
  const scored = c.check?.alive === true && !c.check.dead;
  let head, text, small = [];
  if (o.state === "graduated") { head = "Graduated"; text = "It finished its bonding curve."; }
  else if (o.state === "open" && c.check && !scored) { head = "Still on its curve"; text = "The scorecard leaves out coins without real buyers at 0:30, so this one won’t be scored."; }
  else if (o.state === "open" && Date.now() < due) { head = "Too new to score"; text = "The scorecard counts coins with real buyers at 0:30 once they are at least three days old: had they graduated off the bonding curve by then?"; if (scored) small.push(`This one is old enough to score from ${dayUTC(due)}.`); }
  else if (o.state === "open") { head = "Not graduated"; text = "Still on its bonding curve, three days or more after launch."; }
  else if (o.state === "missing" && Date.now() - l.seen_ms < 10 * 60_000) { head = "Not read yet"; text = "Too new for the chain to show its curve. Try again in a few minutes."; }
  else if (o.state === "missing") { head = "No curve found"; text = "The chain has no bonding curve account for this coin."; }
  else { head = "Not read yet"; text = "We ration our reads from the chain. Try again in a minute."; }
  if (o.readMs && o.state !== "unread") small.push(`Read from the chain ${whenUTC(o.readMs)}.`);
  return [el("span", { class: "kicker quiet", text: "How it ended" }), el(big ? "h2" : "span", { class: big ? null : "serif", text: head }), el("p", { text }),
    small.length ? el("span", { class: "small", text: small.join(" ") }) : null, big ? el("a", { class: "more", href: "/scorecard", text: "How the scorecard works →" }) : null].filter(Boolean);
}

function renderAnswer(c) {
  const l = c.launch, v = verdictOf(c), ch = c.check;
  const meta = [`Launched ${whenUTC(l.seen_ms)}`, l.mayhem && "Mayhem mode", ch && !ch.dead && ch.independent != null && `${ch.independent} independent buyers at 0:30`].filter(Boolean).join(" · ");
  $("#answer").replaceChildren(
    el("div", { class: "answer-head" }, el("a", { class: "sym", href: `/c/${l.mint}`, text: ticker(l.symbol), title: l.name ?? "" }), el("span", { class: "mint", text: short(l.mint) }), pill(v.kind, v.text), el("span", { class: "small", text: meta })),
    el("div", { class: "answer-body" },
      el("div", {}, el("div", { class: "col-head" }, el("span", { class: "kicker quiet", text: "At 0:30" })), el("ul", { class: "checks" }, ...checkItems(c))),
      el("div", { class: "seen" }, ...seenParts(c, false)),
      el("div", { class: "ended" }, ...endedParts(c, false))),
    el("div", { class: "answer-foot" }, el("a", { class: "more", href: `/c/${l.mint}`, text: "Open the coin page →" })));
}

// ── the landing page ─────────────────────────────────────────────────────────────────────────────────────────────────
function renderStats(s, g) {
  tiles($("#stats"), [
    ["Launches", n0(s.launches), `${pct(s.bothFeeds)} seen by both feeds`],
    ["Dead at 0:30", n0(s.dead), "under 3 buyers or $2.75K"],
    ["Pure", n0(s.pureAlive), "every check passed"],
    ["Posted", n0(s.posted.n), `${n0(s.posted.broke5)} broke within 5:00`],
    ["Held back", n0(s.control.n), `${n0(s.control.broke5)} broke within 5:00`],
  ]);
  // the gaps inside these 24 hours, as far as the last data build knows
  const from = s.now - 86_400_000, said = [];
  for (const [a, b] of g?.dark ?? []) if (b > from && a < s.now) said.push([a, `hours our trade feed was down or mostly down (${whenUTC(a)} to ${whenUTC(b)}), when almost every coin read dead`]);
  // one or two stalls by name; more as one line (before 13 Dec the feed fell behind most hours)
  const st = (g?.stalls ?? []).filter((x) => x.to > from && x.from < s.now);
  if (st.length > 2) said.push([st[0].from, `${st.length} stalls in our trade feed, when it ran behind the chain: ${allRead(st.reduce((a, x) => ({ coins: a.coins + x.coins, dead: a.dead + x.dead }), { coins: 0, dead: 0 }))} judged then read dead`]);
  else for (const x of st) said.push([x.from, `a stall in our trade feed (${x.when}, ${x.why}): ${allRead(x)} judged then read dead`]);
  said.sort((x, y) => x[0] - y[0]);
  $("#stats-note").hidden = !said.length;
  $("#stats-note").textContent = said.length ? `These 24 hours include ${said.map((x) => x[1]).join("; and ")}.` : "";
}

function renderPosts(ps) {
  if (!ps.length) { $("#posts").replaceChildren(el("p", { class: "empty", text: "No pure launches yet in this window." })); return; }
  $("#posts").replaceChildren(...ps.map((p) => {
    const last = p.timeline[p.timeline.length - 1];
    const after = p.state === "broken" ? " · broke" : p.state === "dead" ? " · died" : "";
    const state = p.kind === "control" ? ["control", `Held back${after}`] : p.kind !== "posted" ? ["control", `Not posted${after}`] : p.state === "dead" ? ["dead", "Dead"] : p.state === "broken" ? ["broken", "Broken"] : ["pure", Date.now() - p.launched < 15.5 * 60_000 ? "Watching" : "Held up"];
    return el("a", { class: "post", href: `/c/${p.mint}` },
      el("div", { class: "row" }, el("span", { class: "sym", text: ticker(p.symbol) }), el("span", { class: "name", text: p.name }), pill(state[0], state[1]), el("span", { class: "when", text: `posted ${ago(p.posted)}` })),
      el("div", { class: "last", text: last ? `${clock(last.at_ms - p.launched)}  ${last.text}` : `Pure at ${clock(p.posted - p.launched)}. Nothing since.` }));
  }));
}

function renderTape(rows) {
  if (!rows.length) { $("#tape-rows").replaceChildren(el("tr", {}, el("td", { colspan: "4", class: "empty", text: "Nothing judged yet." }))); return; }
  $("#tape-rows").replaceChildren(...rows.map((r) => {
    const n = r.buyers ?? 0;
    const why = r.verdict === "dead" && r.deadReason === "mc" ? `Market cap $${(r.mcUsd / 1000).toFixed(1)}K, under the floor` : r.verdict === "dead" ? (n ? `${n} outside ${n === 1 ? "buyer" : "buyers"}` : "No outside buyers") : r.verdict === "pure" ? `${r.independent} independent buyers` : r.verdict === "not_alive" ? `${r.independent ?? 0} independent buyers` : r.fails.length ? r.fails.map((f) => checkName(f.check, "fail")).join(" · ") : "Picture not read";
    const tr = el("tr", { class: "go", tabindex: "0" },
      el("td", { class: "t", text: ago(r.at) }),
      el("td", { class: "sym" }, el("a", { href: `/c/${r.mint}`, text: ticker(r.symbol) })),
      el("td", {}, pill(r.verdict, VERDICT[r.verdict])),
      el("td", { class: "why hide-s", text: why }));
    const go = () => { location.href = `/c/${r.mint}`; };
    tr.addEventListener("click", (e) => { if (e.target.tagName !== "A") go(); });
    tr.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    return tr;
  }));
}

// The lookup card shows a recent copy from the tape until someone asks for a coin of their own. Only the latest lookup
// may draw: a slow default answer can't land on top of the reader's own.
let asked = false, shown = false, seq = 0;
async function showCoin(mint, note) {
  const msg = $("#lookup-msg"), mine = ++seq;
  msg.className = "lookup-msg"; msg.textContent = "Looking it up.";
  try {
    const c = await api(`coin/${encodeURIComponent(mint)}`);
    if (mine !== seq) return true;
    renderAnswer(c); msg.textContent = note;
    return true;
  } catch (e) {
    if (mine !== seq) return true;
    msg.className = "lookup-msg err";
    msg.textContent = e.status === 404 ? "We haven’t seen that coin. The record covers pump.fun launches since 4 Nov 2026." : e.status === 400 ? "That isn’t a mint address. Paste a coin’s address, or its pump.fun link." : "Couldn’t reach the record. Try again in a moment.";
    return false;
  }
}
async function lookupDefault(tape) {
  if (asked || shown) return;
  const pick = tape.find((r) => r.verdict === "impure" && r.fails.some((f) => f.check === "original")) ?? tape.find((r) => r.verdict === "impure") ?? tape[0];
  if (!pick) return;
  shown = true;
  const ok = await showCoin(pick.mint, pick.fails?.some((f) => f.check === "original") ? "A recent copy from the tape. Paste any mint to look up its own." : "A recent coin from the tape. Paste any mint to look up its own.");
  if (!ok && !asked) shown = false;   // try again on the next poll
}
$("#lookup")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const m = mintIn(e.target.elements.q.value), msg = $("#lookup-msg");
  if (!m) { msg.className = "lookup-msg err"; msg.textContent = "That doesn’t look like a mint. Paste a coin’s address, or its pump.fun link."; return; }
  asked = true;
  showCoin(m, "");
});

async function homePage() {
  const [s, ps, t] = await Promise.all([api("summary"), api("posts?limit=12"), api("tape?limit=25")]);
  const g = await manifest().then(gapsOf).catch(() => null);
  setLive(s); renderStats(s, g); renderPosts(ps); renderTape(t); lookupDefault(t);
}

// ── the coin page ────────────────────────────────────────────────────────────────────────────────────────────────────
let coinSeen = "";
async function coinPage() {
  const mint = location.pathname.split("/")[2] ?? "";
  let c;
  try { c = await api(`coin/${encodeURIComponent(mint)}`); }
  catch (e) {
    if (e.status !== 404 && e.status !== 400) throw e;
    $("#head").replaceChildren(el("a", { class: "more", href: "/#tape", text: "← The tape" }), el("h1", { text: "assay hasn’t seen this coin." }), el("p", { class: "sub", text: "Only pump.fun launches since the silent run started (4 November 2026) are here." }));
    $("#verdict").hidden = true; $(".cols").hidden = true;
    return;
  }
  api("summary").then(setLive).catch(() => setLive(null));
  const g = await manifest().then(gapsOf).catch(() => null);   // the feed's gaps, for the note; one fetch per page load
  const key = JSON.stringify(c) + !!g;
  if (key === coinSeen) return;   // re-rendering an unchanged page would only drop the reader's hover
  coinSeen = key;
  const l = c.launch, ch = c.check, p = c.post, v = verdictOf(c);
  document.title = `${ticker(l.symbol)} · Assay Office`;
  const chips = [l.mayhem && "Mayhem mode", l.quote_mint !== "11111111111111111111111111111111" && "Quoted in another coin", l.holder_reward && "Holder rewards", l.creator_fee_bps && `Creator fee ${+(l.creator_fee_bps / 100).toFixed(2)}%`].filter(Boolean);
  const copy = el("button", { class: "copy", type: "button", text: "Copy" });
  copy.addEventListener("click", async () => { try { await navigator.clipboard.writeText(l.mint); copy.textContent = "Copied"; setTimeout(() => (copy.textContent = "Copy"), 1500); } catch {} });
  $("#head").replaceChildren(
    el("a", { class: "more", href: "/#tape", text: "← The tape" }),
    el("h1", {}, el("span", { class: "sym", text: ticker(l.symbol) }), l.name ?? ""),
    el("div", { class: "mint" }, el("span", { text: l.mint }), copy, el("a", { href: `https://pump.fun/coin/${l.mint}`, rel: "noopener", text: "pump.fun ↗" }), el("a", { href: `https://solscan.io/token/${l.mint}`, rel: "noopener", text: "Solscan ↗" })),
    el("div", { class: "chips" }, el("span", { class: "chip", text: `Launched ${new Date(l.seen_ms).toUTCString().slice(5, 25)} UTC` }), ...chips.map((x) => el("span", { class: "chip", text: x }))));
  const postLine = !p ? "Not posted." : p.kind === "control" ? "Held back for the comparison: watched, not posted." : p.kind === "capped" ? "Not posted: the hourly cap was reached." : p.kind === "unposted" ? "Watched, not posted." : "Posted.";
  $("#verdict").replaceChildren(pill(v.kind, v.kind === "impure" ? "Not pure" : v.text), el("span", { text: `${v.line}${ch ? ` ${postLine}` : ""}` }), el("span", { class: "small", text: ch ? `Written ${clock(ch.at - l.seen_ms)} after launch and never changed.` : "" }));
  const gap = ch && g ? gapNote(l.seen_ms, ch.at, g) : null;
  $("#gap-note").hidden = !gap;
  $("#gap-note").textContent = gap ?? "";
  $("#checks").replaceChildren(...checkItems(c));
  const facts = ch && !ch.dead ? (ch.facts ?? []) : [];
  $("#facts-s").hidden = !facts.length;
  $("#facts").replaceChildren(...facts.map((f) => el("li", {}, el("span", { class: "mark fact", text: "fact" }), el("span", { class: "fact-t", text: f }))));
  $("#post-state").textContent = !p ? "Not posted." : p.kind === "control" ? "Pure, held back as part of the comparison set: watched, not posted." : p.kind === "capped" ? "Pure, not posted: the hourly cap was reached." : p.kind === "unposted" ? "Pure, watched, not posted." : p.state === "broken" ? `Posted, then edited: ${p.broke_reason}` : "Posted to Assay Office.";
  $("#posttext").textContent = p?.text ?? "—";
  $("#seen").replaceChildren(...seenParts(c, true, $("#seen").clientWidth - 48));
  $("#ended").replaceChildren(...endedParts(c, true));
  $("#timeline").replaceChildren(...(c.timeline.length ? c.timeline.map((t) => el("li", {}, el("span", { class: "at", text: clock(t.at_ms - l.seen_ms) }), el("span", { text: t.text }))) : [el("li", { class: "empty", text: "No events." })]));
}

// ── the data page ──────────────────────────────────────────────────────────────────────────────────────────────────
const mb = (b) => `${(b / 1e6).toFixed(1)} MB`;
async function dataPage() {
  const m = await manifest();
  $("#data-built").textContent = `${n0(m.coins)} coins, from ${dayUTC(Date.parse(m.from))} to our backup of ${whenUTC(Date.parse(m.backupTaken))}. Built ${dayUTC(Date.parse(m.built))}.`;
  $("#data-rows").replaceChildren(...m.files.map((f) => {
    const month = /assay-(\d{4})-(\d{2})/.exec(f.name), ym = month ? `${MON[Number(month[2]) - 1]} ${month[1]}` : "";
    return el("tr", {}, el("td", {}, el("a", { href: `/data/${encodeURIComponent(f.name)}`, text: f.name })), el("td", { text: ym }), el("td", { class: "num", text: n0(f.rows) }), el("td", { class: "num", text: mb(f.bytes) }));
  }));
}

// ── boot ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const page = document.body.dataset.page;
const live = () => api("summary").then(setLive);
if (page === "home") scorecard().then(renderRecord).catch((e) => console.error(e));
if (page === "data") dataPage().catch((e) => { console.error(e); $("#data-rows").replaceChildren(el("tr", {}, el("td", { colspan: "4", class: "empty", text: "The file list couldn’t be loaded. Try again in a moment." }))); });
if (page === "scorecard") scorecard().then(renderScorecard).catch((e) => { console.error(e); $("#sc-rows").replaceChildren(el("tr", {}, el("td", { colspan: "5", class: "empty", text: "The scorecard couldn’t be loaded. Try again in a moment." }))); });
const run = page === "home" ? homePage : page === "coin" ? coinPage : live;
let busy = false;   // one poll at a time: a slow answer mustn't stack up behind the timer
const loop = () => { if (busy) return; busy = true; run().catch((e) => { console.error(e); setLive(null); }).finally(() => { busy = false; }); };
loop();
if (page === "home" || page === "coin") setInterval(() => { if (!document.hidden) loop(); }, page === "home" ? 5000 : 10000);
else setInterval(() => { if (!document.hidden) live().catch(() => setLive(null)); }, 30_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) loop(); });   // fresh on return to the tab
