/*
 * Trading Arena - browser side, built with Vue 3 (no build step).
 *
 * This file has NO game rules. Every action goes to the C game (src/api.c),
 * which answers with the whole game state as JSON. Vue then redraws whatever changed.
 * The C game runs in one of two places:
 *   - ./arena-server (src/server.c): actions are sent over HTTP
 *   - this tab, on a static host such as Vercel: index.html loads arena.js, the same
 *     C code compiled to WebAssembly by `make wasm` (see "Talking to the C game")
 *
 * How it fits together:
 *   - `store` holds the latest game state from C plus a few page settings.
 *   - Each component below matches one <script type="text/x-template"> in index.html.
 *   - Money arrives in cents (5000 = $50.00), the same as in the C code.
 */
"use strict";

const { createApp, reactive, ref, computed, watch, onMounted, onBeforeUnmount, nextTick } = Vue;

/* ---------- Small helpers (used in every template) ---------- */

const MONEY = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const COUNT = new Intl.NumberFormat("en-US");
const MAX_ORDER_QTY = 1000000;   /* same limit as portfolio.h */
const MAX_SEED = 2147483647;     /* same limit as server.c */

const money = (cents) => MONEY.format(cents / 100);
const signedMoney = (cents) => (cents > 0 ? "+" : cents < 0 ? "-" : "") + money(Math.abs(cents));
const count = (n) => COUNT.format(n);
/* Basis points -> "+2.35%". Math.trunc matches C's integer division. */
const percent = (bp) => (bp > 0 ? "+" : bp < 0 ? "-" : "") + MONEY.format(Math.abs(bp) / 100) + "%";
const changeBp = (from, to) => (from > 0 ? Math.trunc(((to - from) * 10000) / from) : 0);
const direction = (n) => (n > 0 ? "up" : n < 0 ? "down" : "flat");

/* One color per player, in race order (0 = you, then the three bots). The values live in style.css,
   so they change with the theme. */
const PLAYER_COLORS = ["var(--p0)", "var(--p1)", "var(--p2)", "var(--p3)"];
/* One color per stock, in market order, for the allocation donut (also set in style.css). */
const STOCK_COLORS = ["var(--s0)", "var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)"];
const CASH_COLOR = "var(--cash)";
function colorOf(name) {
  const race = store.state ? store.state.race : [];
  const i = race.findIndex((r) => r.name === name);
  return i >= 0 ? PLAYER_COLORS[i % PLAYER_COLORS.length] : CASH_COLOR;
}
const reducedMotion = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const helpers = { money, signedMoney, count, percent, changeBp, direction, colorOf };

/* Round axis numbers, e.g. 52.00, 56.00, 60.00 instead of 53.21, 57.37 ... */
function niceScale(low, high, wantedTicks) {
  if (high === low) {
    const pad = Math.max(1, Math.round(low * 0.05));
    low -= pad;
    high += pad;
  }
  const roughStep = (high - low) / wantedTicks;
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const ratio = roughStep / magnitude;
  const step = (ratio < 1.5 ? 1 : ratio < 3 ? 2 : ratio < 7 ? 5 : 10) * magnitude;
  const min = Math.floor(low / step) * step;
  const max = Math.ceil(high / step) * step;
  const ticks = [];
  for (let t = min; t <= max + step / 2; t += step) ticks.push(t);
  return { min, max, ticks };
}

/* "M x y L x y ..." for an SVG line through the points. */
const pathFrom = (points) => points.map(([px, py], i) => (i === 0 ? "M" : "L") + px.toFixed(1) + " " + py.toFixed(1)).join(" ");

/* A smooth curve through the points that never overshoots them (monotone cubic,
   Fritsch-Carlson), so a smooth line still shows the true highs and lows. */
function smoothPath(points) {
  const n = points.length;
  if (n < 3) return pathFrom(points);
  const f = (v) => v.toFixed(1);
  const slope = [];
  for (let i = 0; i < n - 1; i++) slope.push((points[i + 1][1] - points[i][1]) / (points[i + 1][0] - points[i][0]));
  const t = [slope[0]];
  for (let i = 1; i < n - 1; i++) t.push(slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2);
  t.push(slope[n - 2]);
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
    const a = t[i] / slope[i], b = t[i + 1] / slope[i], h = a * a + b * b;
    if (h > 9) { const k = 3 / Math.sqrt(h); t[i] = k * a * slope[i]; t[i + 1] = k * b * slope[i]; }
  }
  let d = "M" + f(points[0][0]) + " " + f(points[0][1]);
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = points[i], [x1, y1] = points[i + 1], h = (x1 - x0) / 3;
    d += ` C${f(x0 + h)} ${f(y0 + h * t[i])} ${f(x1 - h)} ${f(y1 - h * t[i + 1])} ${f(x1)} ${f(y1)}`;
  }
  return d;
}

/* The width of an element, kept up to date when the window changes size. */
function useWidth(elRef, fallback) {
  const width = ref(fallback);
  let observer = null;
  onMounted(() => {
    observer = new ResizeObserver((entries) => {
      width.value = Math.max(280, Math.round(entries[0].contentRect.width));
    });
    watch(elRef, (el) => { if (el) observer.observe(el); }, { immediate: true });
  });
  onBeforeUnmount(() => observer && observer.disconnect());
  return width;
}

/* Your name, remembered in this browser only (it can fail in private mode: that's fine). */
const savedName = () => { try { return localStorage.getItem("arena-name") || ""; } catch (e) { return ""; } };
const rememberName = (name) => { try { localStorage.setItem("arena-name", name); } catch (e) { /* ignore */ } };

/* ---------- The store: the game state from C, plus page settings ---------- */

const store = reactive({
  state: null,       /* the latest game state from the server */
  selected: 0,       /* which stock is selected (0-4) */
  busy: false,       /* true while waiting for the server */
  offline: false,    /* true when the server can't be reached */
  inBrowser: typeof createArena === "function",   /* the C game runs in this tab (arena.js) */
  tradeMsg: null,    /* { ok, text } after a trade */
  recap: null,       /* what happened on the day you just finished */
  view: (() => { try { return sessionStorage.getItem("arena-view") === "game" ? "game" : "landing"; } catch (e) { return "landing"; } })(),
});
const setView = (v) => { store.view = v; try { if (v === "game") sessionStorage.setItem("arena-view", "game"); else sessionStorage.removeItem("arena-view"); } catch (e) { /* ignore */ } };

/* ---------- Talking to the C game ----------
 * With arena.js, each action calls the C function api_call() in this tab. The game
 * and the all-time top 10 are kept in this browser's localStorage, so a reload
 * carries on where you were: the game as bytes from api_snapshot(), and scores.txt
 * as the text that scores.c wrote into Emscripten's in-memory file system.
 */
const SAVED_GAME = "arena-game";
const SAVED_SCORES = "arena-scores";
const SCORES_FILE = "scores.txt";   /* same name as scores.h */

const toBase64 = (bytes) => {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(text);
};
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function startBrowserGame() {
  const arena = await createArena();
  try {
    const scores = localStorage.getItem(SAVED_SCORES);
    if (scores) arena.FS.writeFile(SCORES_FILE, scores);
  } catch (e) { /* storage blocked: start with an empty top 10 */ }
  arena._api_start();
  try {
    const saved = localStorage.getItem(SAVED_GAME);
    if (saved) {
      const bytes = fromBase64(saved);
      const at = arena._malloc(bytes.length);
      arena.HEAPU8.set(bytes, at);
      arena._api_restore(at, bytes.length);   /* ignored if it came from another version */
      arena._free(at);
    }
  } catch (e) { /* damaged or blocked: keep the new game */ }
  return arena;
}

function saveBrowserGame(arena) {
  try {
    const at = arena._api_snapshot();
    localStorage.setItem(SAVED_GAME, toBase64(arena.HEAPU8.subarray(at, at + arena._api_snapshot_size())));
    if (arena.FS.analyzePath(SCORES_FILE).exists) {
      localStorage.setItem(SAVED_SCORES, arena.FS.readFile(SCORES_FILE, { encoding: "utf8" }));
    }
  } catch (e) { /* storage full or blocked: the game still works until the tab closes */ }
}

const browserGame = store.inBrowser ? startBrowserGame() : null;

async function askBrowserGame(path, method) {
  const arena = await browserGame;
  const [route, query = ""] = path.split("?");
  const json = arena.ccall("api_call", "string", ["string", "string", "string"], [method, route, query]);
  if (!json) throw new Error("No answer from the C game");
  if (method !== "GET") saveBrowserGame(arena);
  return JSON.parse(json);
}

async function askServer(path, method) {
  const response = await fetch(path, { method });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}

async function callServer(path, method = "POST") {
  if (store.busy) return null;
  store.busy = true;
  try {
    const answer = store.inBrowser ? await askBrowserGame(path, method) : await askServer(path, method);
    store.offline = false;
    store.state = answer.state;
    return answer;
  } catch (error) {
    store.offline = true;
    return null;
  } finally {
    store.busy = false;
  }
}

/* Every component gets the helpers plus `s` (the game state) and `store`. */
const component = (id, extra = {}) => ({
  template: "#" + id,
  ...extra,
  setup(props, ctx) {
    const own = extra.setup ? extra.setup(props, ctx) : {};
    return { store, s: computed(() => store.state), ...helpers, ...own };
  },
});

/* ---------- Small pieces ---------- */

/* A "+2.35%" text that is green/red AND has a sign, so color is never the only clue. */
const ChangeText = {
  template: "#change-text-tpl",
  props: { bp: { type: Number, required: true }, suffix: { type: String, default: "" } },
  setup(props) {
    return {
      dir: computed(() => direction(props.bp)),
      text: computed(() => percent(props.bp) + props.suffix),
    };
  },
};

const DayRecap = component("day-recap-tpl", { props: ["recap"], emits: ["close"] });

/* Money (in cents) that counts from its old value to the new one in about 0.6 s. */
const CountUp = {
  template: "#count-up-tpl",
  props: { value: { type: Number, required: true }, signed: { type: Boolean, default: false } },
  setup(props) {
    const current = ref(props.value);
    let frame = 0;
    watch(() => props.value, (to, from) => {
      cancelAnimationFrame(frame);
      if (reducedMotion() || from === undefined) { current.value = to; return; }
      const start = performance.now(), duration = 600;
      const tick = (now) => {
        const k = Math.min(1, (now - start) / duration), ease = 1 - (1 - k) ** 3;
        current.value = Math.round(from + (to - from) * ease);
        if (k < 1) frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    });
    onBeforeUnmount(() => cancelAnimationFrame(frame));
    const shown = computed(() => (props.signed ? signedMoney(current.value) : money(current.value)));
    return { shown };
  },
};

/* A tiny line with no axes, for the market tiles. */
const Sparkline = {
  template: "#sparkline-tpl",
  props: { history: { type: Array, required: true }, dir: { type: String, default: "flat" } },
  setup(props) {
    const path = computed(() => {
      const h = props.history, width = 96, height = 28, pad = 3;
      const low = Math.min(...h), high = Math.max(...h);
      const last = Math.max(1, h.length - 1);
      return smoothPath(h.map((p, day) => [
        pad + (day / last) * (width - 2 * pad),
        high === low ? height / 2 : pad + ((high - p) / (high - low)) * (height - 2 * pad),
      ]));
    });
    return { path };
  },
};

/* ---------- Page sections ---------- */

const selectStock = (i) => { store.selected = i; store.tradeMsg = null; };

const Standings = component("standings-tpl");

const dayBp = (stock) => {
  const h = stock.history;
  return h.length >= 2 ? changeBp(h[h.length - 2], stock.price) : 0;
};

/* Market tiles: tinted by today's move (a heat map), and flashed once when the price changes. */
const StockList = component("stock-list-tpl", {
  setup() {
    const heat = (bp) => {
      if (bp === 0) return "heat-flat";
      const level = Math.abs(bp) < 100 ? 1 : Math.abs(bp) < 400 ? 2 : 3;
      return (bp > 0 ? "heat-up-" : "heat-down-") + level;
    };
    const flashing = reactive([false, false, false, false, false]);
    watch(() => store.state && store.state.day, (day, before) => {
      if (day === undefined || before === undefined || day === before) return;
      store.state.stocks.forEach((st, i) => {
        flashing[i] = false;
        requestAnimationFrame(() => { flashing[i] = dayBp(st) !== 0; });
      });
      setTimeout(() => flashing.fill(false), 1000);
    });
    return { select: selectStock, dayBp, heat, flashing };
  },
});

/* The four cards at the top: net worth, today's profit or loss, rank, cash. */
const ICONS = {
  wallet: "M3 7h15a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V7zM3 7l12-4v4M16.5 14h.01",
  chart: "M3 3v18h18M7 15l4-4 3 3 6-6",
  trophy: "M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4zM17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3",
  coins: "M9 6a6 3 0 1 0 12 0a6 3 0 1 0-12 0M9 6v5c0 1.7 2.7 3 6 3s6-1.3 6-3V6M3 11c0 1.7 2.7 3 6 3M3 11v5c0 1.7 2.7 3 6 3s6-1.3 6-3",
};
const ORDINAL = ["1st", "2nd", "3rd", "4th"];
const arrowPct = (bp) => (bp > 0 ? "↑ " : bp < 0 ? "↓ " : "") + MONEY.format(Math.abs(bp) / 100) + "%";

const StatCards = component("stat-cards-tpl", {
  setup() {
    const cards = computed(() => {
      const s = store.state, you = s.you;
      const mine = s.race.find((r) => r.isYou).worth;
      const before = mine.length >= 2 ? mine[mine.length - 2] : mine[0];
      const todayCents = you.netWorth - before;
      const todayBp = changeBp(before, you.netWorth);
      const totalBp = changeBp(s.startCash, you.netWorth);

      const rank = s.leaderboard.findIndex((p) => p.isYou) + 1;
      /* Yesterday's rank, from everyone's net worth one day back. */
      let moved = 0;
      if (mine.length >= 2) {
        const at = mine.length - 2;
        const order = s.race.map((r, i) => ({ i, v: r.worth[at], you: r.isYou }))
          .sort((a, b) => b.v - a.v || a.i - b.i);
        moved = (order.findIndex((o) => o.you) + 1) - rank;
      }
      const leader = s.leaderboard[0], second = s.leaderboard[1];
      const allTied = s.leaderboard.every((p) => p.netWorth === leader.netWorth);
      const rankNote = allTied ? "All four players have the same net worth"
        : rank === 1 && you.netWorth === second.netWorth ? "Tied with " + second.name
        : rank === 1 ? "Ahead of " + second.name + " by " + money(you.netWorth - second.netWorth)
        : "Behind " + leader.name + " by " + money(leader.netWorth - you.netWorth);

      return [
        { key: "worth", label: "Net worth", cents: you.netWorth, icon: ICONS.wallet, tone: "violet",
          badge: arrowPct(totalBp), badgeDir: direction(totalBp), note: "Started with " + money(s.startCash) },
        { key: "today", label: "Today's profit or loss", cents: todayCents, signed: true, icon: ICONS.chart,
          tone: todayCents < 0 ? "red" : "green", badge: s.day > 0 ? arrowPct(todayBp) : "", badgeDir: direction(todayBp),
          note: s.day === 0 ? "Press Next day to start the market" : "Change on day " + s.day },
        { key: "rank", label: "Your rank", text: ORDINAL[rank - 1] + " of " + s.leaderboard.length, icon: ICONS.trophy,
          tone: "amber", badge: moved > 0 ? "↑ " + moved + " place" : moved < 0 ? "↓ " + -moved + " place" : "",
          badgeDir: direction(moved), note: rankNote },
        { key: "cash", label: "Cash", cents: you.cash, icon: ICONS.coins, tone: "blue",
          badge: "", note: "Fees paid " + money(you.feesPaid) },
      ];
    });
    return { cards };
  },
});

/* Where your money is: cash plus each stock you own, as a donut. */
const Allocation = component("allocation-tpl", {
  setup() {
    const R = 46, C = 2 * Math.PI * R;
    const parts = computed(() => {
      const s = store.state, you = s.you;
      const list = s.stocks.map((st, i) => ({ key: st.symbol, label: st.symbol, value: you.shares[i] * st.price, color: STOCK_COLORS[i] }))
        .filter((p) => p.value > 0);
      list.push({ key: "cash", label: "Cash", value: you.cash, color: CASH_COLOR });
      return list;
    });
    const segments = computed(() => {
      const total = parts.value.reduce((sum, p) => sum + p.value, 0) || 1;
      const gap = parts.value.length > 1 ? 2 : 0;
      let used = 0;
      return parts.value.map((p) => {
        const len = (p.value / total) * C;
        const draw = Math.max(0, len - gap);
        const seg = { ...p, dash: draw.toFixed(2) + " " + (C - draw).toFixed(2), offset: (-used).toFixed(2),
                      pctText: MONEY.format((p.value / total) * 100).replace(/\.?0+$/, "") + "%" };
        used += len;
        return seg;
      });
    });
    const investedPct = computed(() => {
      const you = store.state.you;
      return you.netWorth > 0 ? Math.round(((you.netWorth - you.cash) * 100) / you.netWorth) : 0;
    });
    const label = computed(() => segments.value.map((x) => x.label + " " + x.pctText).join(", "));
    return { segments, investedPct, label };
  },
});

const PriceChart = component("price-chart-tpl", {
  setup() {
    const wrap = ref(null);
    const svg = ref(null);
    const width = useWidth(wrap, 640);
    const height = 12 + 4 * PAPER + 28;   /* plot is 4 paper squares tall */
    const m = { top: 12, right: 12, bottom: 28, left: 64 };
    const hover = ref(null);

    const stock = computed(() => store.state.stocks[store.selected]);
    const history = computed(() => stock.value.history);
    const numDays = computed(() => store.state.numDays);
    /* The market index, scaled to start at this stock's day-0 price, so you can
       see whether the stock did better or worse than the whole market. */
    const marketLine = computed(() =>
      store.state.indexHistory.map((v) => (history.value[0] * v) / store.state.indexStart));
    const scale = computed(() => paperScale(
      Math.min(...history.value, ...marketLine.value), Math.max(...history.value, ...marketLine.value), 4));

    const plotW = computed(() => width.value - m.left - m.right);
    const plotH = height - m.top - m.bottom;
    const paperX = computed(() => Array.from({ length: Math.floor(plotW.value / PAPER) + 1 }, (_, i) => m.left + i * PAPER));
    const x = (day) => m.left + (day / numDays.value) * plotW.value;
    const y = (price) => m.top + ((scale.value.max - price) / (scale.value.max - scale.value.min)) * plotH;

    const points = computed(() => history.value.map((p, day) => [x(day), y(p)]));
    const linePath = computed(() => smoothPath(points.value));
    const areaPath = computed(() => {
      const pts = points.value, bottom = m.top + plotH;
      return linePath.value + ` L${pts[pts.length - 1][0].toFixed(1)} ${bottom} L${pts[0][0].toFixed(1)} ${bottom} Z`;
    });
    const marketPath = computed(() =>
      marketLine.value.length > 1 ? smoothPath(marketLine.value.map((v, day) => [x(day), y(v)])) : "");
    const dayTicks = computed(() => [0, 5, 10, 15, 20, 25, 30].filter((d) => d <= numDays.value));
    const marks = computed(() => store.state.trades.filter((t) => t.stock === store.selected));
    const sinceStartBp = computed(() => changeBp(history.value[0], stock.value.price));
    const reversedDays = computed(() => history.value.map((p, d) => d).reverse());
    const label = computed(() =>
      `${stock.value.name} price chart, day 0 to day ${history.value.length - 1}. Now ${money(stock.value.price)}.`);

    function onMove(event) {
      const box = svg.value.getBoundingClientRect();
      const mouseX = ((event.clientX - box.left) / box.width) * width.value;
      const day = Math.round(((mouseX - m.left) / plotW.value) * numDays.value);
      hover.value = day >= 0 && day < history.value.length ? day : null;
    }
    /* Keep the tooltip inside the chart: flip it to the left on the right half. */
    const tipStyle = computed(() => {
      if (hover.value === null) return {};
      const left = (x(hover.value) / width.value) * 100;
      const top = Math.max(0, y(history.value[hover.value]) - 70) + "px";
      return left > 60
        ? { right: (100 - left) + "%", top, marginRight: "12px" }
        : { left: left + "%", top, marginLeft: "12px" };
    });

    return { wrap, svg, width, height, m, hover, stock, history, marketLine, scale, x, y, linePath, areaPath,
             marketPath, dayTicks, marks, sinceStartBp, paperX, plotW, reversedDays, label, onMove, tipStyle };
  },
});

/* ---------- Chart paper and the race ---------- */

/* One square of the page grid, in CSS pixels. Every chart draws its gridlines on this step. */
const PAPER = 56;

/*
 * A real game, recorded from the C server. Not made up in JavaScript.
 * Seed 1. "You" bought as many Durian Tech (DTEC) shares as possible on day 0 (49 shares,
 * fee 14.70) and held them to day 30. The bots play as always. Values are net worth in cents.
 *
 * To record it again from the repository root (use a scratch folder because a finished game writes scores.txt):
 *   make arena-server
 *   mkdir -p /tmp/arena-replay && cp arena-server /tmp/arena-replay/ && cd /tmp/arena-replay
 *   ./arena-server 8793 &
 *   curl -s -X POST 'localhost:8793/api/new?seed=1&name=You' > new.json
 *   curl -s -X POST 'localhost:8793/api/buy?stock=3&qty=49' > buy.json  # 49 = new.json state.you.maxAffordable[3]
 *   for i in $(seq 30); do curl -s -X POST localhost:8793/api/next > day-$i.json; done
 *   # copy state.race[i].worth from day-30.json; event days come from state.news in each day file
 */
const RACE_REPLAY = {
  seed: 1,
  numDays: 30,
  startCash: 1000000,
  players: [
    { name: "You", short: "You", isYou: true, worth: [1000000, 1024794, 1070364, 1071589, 1102851, 1137543, 1028322, 1002548, 1042581, 1031801, 1024500, 761909, 776903, 795817, 785674, 787438, 775188, 763575, 809978, 847169, 917092, 875981, 866279, 841681, 794984, 757156, 816005, 761664, 730794, 755833, 786556] },
    { name: "Careful Kim", short: "Kim", worth: [1000000, 1000000, 1000000, 1000000, 1000000, 1000000, 999122, 1007497, 1023998, 978821, 965245, 940214, 931996, 916734, 914852, 920458, 907196, 919221, 938209, 943324, 973967, 973534, 956133, 953385, 944972, 931223, 941229, 916486, 932755, 956043, 960809] },
    { name: "Trend Tom", short: "Tom", worth: [1000000, 1000000, 999645, 999920, 1006659, 1008726, 983866, 983866, 983499, 934783, 934783, 934783, 934783, 934172, 939448, 938229, 912222, 911885, 909278, 897484, 918765, 920281, 898744, 898744, 898167, 893839, 915075, 912109, 912109, 912109, 911519] },
    { name: "Random Rita", short: "Rita", worth: [1000000, 1000000, 1000000, 1000000, 1000000, 999897, 995715, 997195, 1006865, 992571, 1006489, 1004503, 1004670, 1004670, 1004670, 1004670, 1004507, 1002688, 1002673, 1001739, 1004391, 1004894, 1003617, 1003614, 1003527, 1002697, 1005246, 1002518, 1005972, 1006871, 1008183] },
  ],
  /* From state.news on those days. */
  events: [
    { day: 6, label: "Market crash", short: "Crash" },
    { day: 11, label: "Durian Tech scandal", short: "Scandal" },
  ],
};

/*
 * Seed 1 stock prices, recorded from the C server (not made up in JavaScript).
 * Prices are the same in every seed 1 game, whatever the players do.
 * To record again (in an empty scratch folder; finishing a game writes scores.txt there):
 *   ./arena-server 8795 &
 *   curl -X POST 'localhost:8795/api/new?seed=1'
 *   for i in $(seq 30); do curl -s -X POST localhost:8795/api/next > last.json; done
 *   # copy state.stocks[i].history and state.indexHistory from last.json
 * volPct is state.stocks[i].volatilityBp / 100.
 */
const SEED1 = {
  stocks: [
    { symbol: "GRF", name: "Golden Rice Farms", volPct: 2, history: [5000, 4951, 5027, 4961, 4918, 4914, 4662, 4597, 4550, 4479, 4404, 4326, 4350, 4274, 4304, 4246, 4320, 4402, 4369, 4369, 4403, 4403, 4371, 4424, 4482, 4403, 4419, 4392, 4982, 4942, 4862] },
    { symbol: "BSR", name: "Bangkok Sky Rail", volPct: 3, history: [12000, 11772, 11533, 11327, 11599, 11398, 10715, 10995, 11104, 8903, 11070, 10782, 10889, 11058, 11430, 11418, 11642, 11525, 11480, 11568, 12086, 12273, 12173, 12246, 12269, 12286, 13104, 13072, 12725, 12578, 12694] },
    { symbol: "MNGO", name: "Mango Energy", volPct: 4, history: [8000, 8194, 7932, 7939, 8061, 7824, 6930, 6905, 8032, 7896, 8023, 7785, 7964, 7909, 8218, 8417, 8161, 8319, 8477, 8662, 9104, 9324, 9137, 9132, 9327, 9379, 9937, 9831, 9461, 9232, 9035] },
    { symbol: "DTEC", name: "Durian Tech", volPct: 6, history: [20000, 20536, 21466, 21491, 22129, 22837, 20608, 20082, 20899, 20679, 20530, 15171, 15477, 15863, 15656, 15692, 15442, 15205, 16152, 16911, 18338, 17499, 17301, 16799, 15846, 15074, 16275, 15166, 14536, 15047, 15674] },
    { symbol: "LUCK", name: "Lucky Coin Crypto", volPct: 12, history: [1500, 1539, 1478, 1543, 1459, 1439, 1153, 1237, 1164, 1073, 964, 951, 894, 804, 859, 909, 814, 885, 977, 885, 1018, 1052, 937, 936, 923, 846, 860, 762, 760, 851, 929] },
  ],
  /* From state.news: day 6 "Market crash! ...", day 8 "Mango Energy posts record profits! ..." */
  mangoEvents: [{ day: 6, label: "Market crash" }, { day: 8, label: "Mango Energy news" }],
};

/* A value scale that fits exactly `cells` squares of chart paper, with a round step. */
function paperScale(low, high, cells) {
  if (high === low) { low -= 100; high += 100; }
  const raw = (high - low) / cells;
  const mag = 10 ** Math.floor(Math.log10(raw));
  for (const k of [1, 2, 2.5, 5, 10, 20]) {
    const step = k * mag;
    const min = Math.floor(low / step) * step;
    if (min + step * cells >= high) {
      const ticks = [];
      for (let i = 0; i <= cells; i++) ticks.push(min + i * step);
      return { min, max: min + step * cells, step, ticks };
    }
  }
  return { min: low, max: high, step: raw, ticks: [low, high] };
}

/* Spread name labels at the line ends so they never overlap: at least `gap` px apart, inside lo..hi. */
function placeLabels(items, lo, hi, gap) {
  items.sort((a, b) => a.want - b.want);
  items.forEach((it, k) => { it.y = Math.max(it.want, lo, k ? items[k - 1].y + gap : lo); });
  for (let k = items.length - 1; k >= 0; k--) {
    const limit = k === items.length - 1 ? hi : items[k + 1].y - gap;
    if (items[k].y > limit) items[k].y = limit;
  }
  return items;
}

const ORD = ["1st", "2nd", "3rd", "4th"];
const valueAt = (worth, t) => {
  const f = Math.min(Math.floor(t), worth.length - 1);
  return f >= worth.length - 1 ? worth[worth.length - 1] : worth[f] + (worth[f + 1] - worth[f]) * (t - f);
};

/* The race chart used on the landing page, in the game and on the results screen. */
const RacePlot = {
  template: "#race-plot-tpl",
  props: {
    players: { type: Array, required: true },   /* [{ name, short, isYou, worth[] }] in race order */
    t: { type: Number, required: true },          /* days shown, may be fractional while animating */
    numDays: { type: Number, default: 30 },
    startCash: { type: Number, default: 1000000 },
    cells: { type: Number, default: 4 },          /* plot height in paper squares */
    snap: { type: Boolean, default: false },      /* true: put the plot on the page grid itself */
    events: { type: Array, default: () => [] },
    ranks: { type: Boolean, default: true },
    label: { type: String, default: "" },
    compact: { type: Boolean, default: false },   /* narrow margins even when wide (results dialog) */
  },
  setup(props) {
    const wrap = ref(null);
    const width = useWidth(wrap, 640);
    const narrow = computed(() => props.compact || width.value < 480);
    const gid = "yf" + Math.random().toString(36).slice(2, 8);
    const off = reactive({ x: 0, y: 0 });

    /* Page-grid alignment: the page grid starts at the top-left of the document and scrolls with it,
       so only the chart's position in the document matters. Re-measured on resize and font load. */
    function measure() {
      if (!props.snap || !wrap.value) return;
      const r = wrap.value.getBoundingClientRect();
      const px = r.left + window.scrollX, py = r.top + window.scrollY;
      off.x = ((PAPER - (px % PAPER)) % PAPER);
      off.y = ((PAPER - (py % PAPER)) % PAPER);
    }
    let ro = null;
    onMounted(() => {
      measure();
      window.addEventListener("resize", measure);
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(measure);
      ro = new ResizeObserver(measure);
      if (wrap.value) ro.observe(wrap.value);
      if (wrap.value && wrap.value.closest(".l-hero")) ro.observe(wrap.value.closest(".l-hero"));
    });
    onBeforeUnmount(() => { window.removeEventListener("resize", measure); if (ro) ro.disconnect(); });

    const g = computed(() => {
      const W = width.value;
      const axisW = narrow.value ? 48 : 64, labelW = narrow.value ? 56 : 116;
      let left = axisW, top = 16;
      if (props.snap) {
        left = off.x; while (left < axisW) left += PAPER;
        top = off.y; while (top < 16) top += PAPER;
      }
      /* On the page (snap) the plot is whole squares wide. In a card it fills the width. */
      const w = props.snap ? Math.max(2, Math.floor((W - left - labelW) / PAPER)) * PAPER : Math.max(2 * PAPER, W - left - labelW);
      return { left, top, w, h: props.cells * PAPER, cols: Math.floor(w / PAPER) };
    });
    /* Fixed height, so measuring never changes the layout. */
    const height = computed(() => (props.snap ? 16 + PAPER : 16) + props.cells * PAPER + 32);

    const scale = computed(() => {
      const all = props.players.flatMap((p) => p.worth).concat([props.startCash]);
      return paperScale(Math.min(...all), Math.max(...all), props.cells);
    });
    const x = (day) => g.value.left + (day / props.numDays) * g.value.w;
    const y = (v) => g.value.top + ((scale.value.max - v) / (scale.value.max - scale.value.min)) * g.value.h;

    /* Axis numbers: whole units ("12,000") when the step is a whole number of units, else money ("9,999.50"). */
    const axisText = (v) => (scale.value.step % 100 === 0 ? COUNT.format(v / 100) : money(v));
    const hLines = computed(() => scale.value.ticks.map((v) => ({ v, y: y(v), text: axisText(v) })));
    const vLines = computed(() => Array.from({ length: g.value.cols + 1 }, (_, i) => g.value.left + i * PAPER));
    const dayTicks = computed(() => (narrow.value ? [0, 10, 20, 30] : [0, 5, 10, 15, 20, 25, 30]));

    const tt = computed(() => Math.max(0, Math.min(props.t, props.players[0].worth.length - 1)));
    const pathFor = (worth) => {
      const f = Math.floor(tt.value), pts = [];
      for (let d = 0; d <= f; d++) pts.push([x(d), y(worth[d])]);
      if (tt.value > f) pts.push([x(tt.value), y(valueAt(worth, tt.value))]);
      return pts.length > 1 ? pathFrom(pts) : "";
    };
    const now = computed(() => props.players.map((p, i) => ({ i, v: valueAt(p.worth, tt.value) })));
    const rankOf = computed(() => {
      const order = now.value.slice().sort((a, b) => b.v - a.v || a.i - b.i);
      const r = []; order.forEach((o, k) => { r[o.i] = k; }); return r;
    });
    /* Bots first, you last, so your line is on top. */
    const lines = computed(() => props.players.map((p, i) => ({ p, i }))
      .sort((a, b) => Number(!!a.p.isYou) - Number(!!b.p.isYou))
      .map(({ p, i }) => ({ key: i, isYou: !!p.isYou, color: PLAYER_COLORS[i], dash: i, d: pathFor(p.worth),
                            ex: x(tt.value), ey: y(now.value[i].v) })));
    const youArea = computed(() => {
      const k = props.players.findIndex((p) => p.isYou);
      if (k < 0 || tt.value < 0.05) return "";
      const d = pathFor(props.players[k].worth), bottom = g.value.top + g.value.h;
      return d ? d + ` L${x(tt.value).toFixed(1)} ${bottom} L${x(0).toFixed(1)} ${bottom} Z` : "";
    });
    const labels = computed(() => placeLabels(props.players.map((p, i) => ({
      key: i, isYou: !!p.isYou, color: PLAYER_COLORS[i], want: y(now.value[i].v), rank: rankOf.value[i] + 1,
      text: narrow.value ? (p.short || p.name.split(" ").pop()).slice(0, 8) : p.name.slice(0, 14),
    })), g.value.top + 4, g.value.top + g.value.h - 2, 18));
    const shownEvents = computed(() => props.events.filter((e) => e.day <= tt.value)
      .map((e, k) => ({ ...e, x: x(e.day), y: g.value.top + 14 + (k % 2) * 16, text: narrow.value ? e.short : e.label })));

    return { wrap, gid, width, height, narrow, g, scale, x, y, hLines, vLines, dayTicks, lines, youArea, labels, shownEvents, money };
  },
};

/* The landing page hero: the recorded race in fast forward. */
const LiveRace = component("live-race-tpl", {
  emits: ["play-seed"],
  setup() {
    const R = RACE_REPLAY;
    const MS_PER_DAY = 300, START_DELAY = 600;
    const still = reducedMotion();
    const t = ref(still ? R.numDays : 0);
    const phase = ref(still ? "done" : "idle");   /* idle, playing, paused, done */
    const root = ref(null);
    let raf = 0, last = 0, io = null, timer = 0, autoPaused = false;

    function frame(now) {
      t.value = Math.min(R.numDays, t.value + (now - last) / MS_PER_DAY);
      last = now;
      if (t.value >= R.numDays) { phase.value = "done"; return; }
      raf = requestAnimationFrame(frame);
    }
    function run() { phase.value = "playing"; last = performance.now(); raf = requestAnimationFrame(frame); }
    function pause() { cancelAnimationFrame(raf); phase.value = "paused"; }
    function toggle() {
      if (phase.value === "playing") pause();
      else if (phase.value === "paused") run();
      else { t.value = 0; run(); }
    }
    function onVisibility() {
      if (document.hidden && phase.value === "playing") { pause(); autoPaused = true; }
      else if (!document.hidden && autoPaused) { autoPaused = false; run(); }
    }
    onMounted(() => {
      if (still) return;
      document.addEventListener("visibilitychange", onVisibility);
      io = new IntersectionObserver((entries) => {
        if (entries[0].isIntersecting && phase.value === "idle") { timer = setTimeout(run, START_DELAY); io.disconnect(); }
      }, { threshold: 0.4 });
      if (root.value) io.observe(root.value);
    });
    onBeforeUnmount(() => {
      cancelAnimationFrame(raf); clearTimeout(timer); if (io) io.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    });

    const day = computed(() => Math.floor(t.value));
    const buttonText = computed(() => ({ playing: "Pause", paused: "Resume", done: "Watch again", idle: "Pause" })[phase.value]);
    const final = R.players.map((p, i) => ({ i, name: p.name, v: p.worth[R.numDays] }))
      .sort((a, b) => b.v - a.v || a.i - b.i);
    const youRank = final.findIndex((f) => f.i === 0);
    const finalText = (final[0].i === 0 ? `Day ${R.numDays}. You win.` : `Day ${R.numDays}. ${final[0].name} wins. You finish ${ORD[youRank]}.`);
    const summary = "Replay of a real game on seed 1. You bought 49 shares of Durian Tech on day 0 and held them. " +
      "You led on 9 of the first 10 days, then fell to last after a Durian Tech scandal on day 11. Final net worth, " +
      final.map((f) => `${f.name} ${money(f.v)}`).join(", ") + ".";
    const rows = Array.from({ length: R.numDays + 1 }, (_, d) => ({ d, v: R.players.map((p) => p.worth[d]) }));
    return { R, t, phase, root, day, still, toggle, buttonText, finalText, summary, rows };
  },
});

const RaceChart = component("race-chart-tpl", {
  setup() {
    const players = computed(() => store.state.race.map((r) => ({ name: r.name, short: r.isYou ? r.name : r.name.split(" ").pop(), isYou: r.isYou, worth: r.worth })));
    const label = computed(() =>
      `Net worth of all players from day 0 to day ${store.state.day}. Leading: ${store.state.leaderboard[0].name}.`);
    return { players, label };
  },
});

const TradePanel = component("trade-panel-tpl", {
  setup() {
    const side = ref("buy");
    const qty = ref("10");

    const stock = computed(() => store.state.stocks[store.selected]);
    /* Worked out by the C server (portfolio.c), so the fee rule lives in one place. */
    const maxBuy = computed(() => Math.min(MAX_ORDER_QTY, store.state.you.maxAffordable[store.selected]));
    const owned = computed(() => store.state.you.shares[store.selected]);

    const qtyNum = computed(() => {
      if (!/^\d+$/.test(qty.value)) return null;
      const n = Number(qty.value);
      return n >= 1 && n <= MAX_ORDER_QTY ? n : null;
    });
    const value = computed(() => (qtyNum.value === null ? 0 : qtyNum.value * stock.value.price));
    /* For showing an estimate only: the C server charges the real fee.
       Same rule as trade_fee() in portfolio.c: feeBp of the value, rounded up. */
    const fee = computed(() => (value.value > 0 ? Math.ceil((value.value * store.state.feeBp) / 10000) : 0));

    const error = computed(() => {
      if (qty.value === "" || store.state.gameOver) return "";
      if (qtyNum.value === null) return "Shares must be a whole number from 1 to 1,000,000.";
      if (side.value === "buy" && qtyNum.value > maxBuy.value) return "You can afford at most " + count(maxBuy.value) + ", fee included.";
      if (side.value === "sell" && qtyNum.value > owned.value) return "You only own " + count(owned.value) + ".";
      return "";
    });
    const canSubmit = computed(() =>
      !store.busy && !store.state.gameOver && qtyNum.value !== null && error.value === "");

    const chips = computed(() => {
      const part = (n, pct) => Math.floor((n * pct) / 100);
      return side.value === "buy"
        ? [{ label: "10", qty: Math.min(10, maxBuy.value) }, { label: "25%", qty: part(maxBuy.value, 25) },
           { label: "50%", qty: part(maxBuy.value, 50) }, { label: "Max", qty: maxBuy.value }]
        : [{ label: "25%", qty: part(owned.value, 25) }, { label: "50%", qty: part(owned.value, 50) },
           { label: "All", qty: owned.value }];
    });

    function setSide(next) {
      side.value = next;
      store.tradeMsg = null;
      if (next === "sell" && owned.value > 0 && (qtyNum.value === null || qtyNum.value > owned.value)) {
        qty.value = String(owned.value);
      }
    }
    /* Switching stocks: if you own none of the new one, go back to buying. */
    watch(() => store.selected, () => { if (owned.value === 0) side.value = "buy"; });

    async function submit() {
      if (!canSubmit.value) return;
      const answer = await callServer(`/api/${side.value}?stock=${store.selected}&qty=${qtyNum.value}`);
      if (answer) store.tradeMsg = { ok: answer.ok, text: answer.message };
      /* Sold everything: back to buying, with a fresh amount. */
      if (answer && answer.ok && side.value === "sell" && owned.value === 0) {
        side.value = "buy";
        qty.value = "10";
      }
    }

    /* The - and + buttons next to the shares box. */
    function step(by) {
      const now = /^\d+$/.test(qty.value) ? Number(qty.value) : 0;
      qty.value = String(Math.min(MAX_ORDER_QTY, Math.max(1, now + by)));
    }

    return { side, qty, stock, maxBuy, owned, qtyNum, value, fee, error, canSubmit, chips, setSide, submit, step };
  },
});

const AccountPanel = component("account-panel-tpl", {
  setup() {
    const holdings = computed(() => {
      const you = store.state.you;
      return store.state.stocks.map((stock, i) => ({
        index: i, symbol: stock.symbol, shares: you.shares[i], avg: you.avgCost[i],
        value: you.shares[i] * stock.price, pl: you.profitLoss[i],
        plBp: changeBp(you.costBasis[i], you.costBasis[i] + you.profitLoss[i]),
      })).filter((h) => h.shares > 0);
    });
    return { holdings, select: selectStock };
  },
});

const TradesList = component("trades-list-tpl", {
  setup() {
    return { newestFirst: computed(() => store.state.trades.slice().reverse()) };
  },
});

const BotsList = component("bots-list-tpl", {
  setup() {
    function describe(lastTrades) {
      const parts = [];
      lastTrades.forEach((change, i) => {
        if (change > 0) parts.push("Bought " + count(change) + " " + store.state.stocks[i].symbol);
        if (change < 0) parts.push("Sold " + count(-change) + " " + store.state.stocks[i].symbol);
      });
      return parts.length > 0 ? parts.join(", ") : "No trades";
    }
    return { describe };
  },
});

const AllTime = component("all-time-tpl");

/* ---------- Dialogs: start a game, see the results ---------- */
let goHomeHook = () => {};

const StartDialog = component("start-dialog-tpl", {
  setup(props, { expose }) {
    const dlg = ref(null);
    const name = ref(savedName());
    const seed = ref("");
    let presetSeed = false;
    /* You can go back to the current game once it has started (a day passed or a trade made). */
    const resumable = computed(() => !!store.state && (store.state.day > 0 || store.state.trades.length > 0));
    const seedError = computed(() => {
      if (seed.value === "") return "";
      return /^\d+$/.test(seed.value) && Number(seed.value) <= MAX_SEED
        ? "" : "Use a whole number, or leave it empty for a random game.";
    });

    const open = (opts = {}) => {
      if (dlg.value.open) return;
      seed.value = opts.seed == null ? "" : String(opts.seed);
      presetSeed = opts.seed != null;
      dlg.value.showModal();
    };
    const seedWasEdited = () => { presetSeed = false; };
    const onClose = () => {
      if (presetSeed) seed.value = "";
      presetSeed = false;
    };
    const close = () => dlg.value.close();
    /* Starting over throws away a game in progress, so say so. */
    const endsGame = computed(() => resumable.value && !store.state.gameOver);
    /* Esc closes it only when there is a game to go back to. */
    const onCancel = (event) => { if (!resumable.value) event.preventDefault(); };

    async function start() {
      if (seedError.value) return;
      const params = new URLSearchParams();
      if (seed.value !== "") params.set("seed", seed.value);
      if (name.value.trim() !== "") params.set("name", name.value.trim());
      rememberName(name.value.trim());
      store.selected = 0;
      store.tradeMsg = null;
      store.recap = null;
      const answer = await callServer("/api/new" + (params.toString() ? "?" + params : ""));
      if (answer) {
        seed.value = "";
        close();
      }
    }
    const backHome = () => { close(); goHomeHook(); };
    expose({ open });
    return { dlg, name, seed, resumable, endsGame, seedError, open, close, onCancel, onClose, seedWasEdited, start, backHome };
  },
});

const ResultsDialog = component("results-dialog-tpl", {
  emits: ["new-game"],
  setup(props, { emit, expose }) {
    const dlg = ref(null);
    const rank = computed(() => store.state.leaderboard.findIndex((p) => p.isYou) + 1);
    const title = computed(() => (rank.value === 1 ? "You won" : "You finished " + ["1st", "2nd", "3rd", "4th"][rank.value - 1]));
    const savedNote = computed(() => {
      const s = store.state;
      if (!s.resultSaved) return "";
      return s.yourPlace > 0
        ? "Saved to scores.txt. You placed number " + s.yourPlace + " in the all-time top 10."
        : "Saved to scores.txt, but not in the top 10 this time.";
    });
    /* The lesson numbers come from the C server (display.c), the same as the terminal. */
    const lessonRows = computed(() => {
      const s = store.state, best = s.stocks[s.lesson.bestStock];
      return [
        { label: "Traded like you did", value: s.you.netWorth },
        { label: "Kept all your cash", value: s.startCash },
        { label: "Followed the market index", value: s.lesson.followIndexValue },
        { label: "Bought " + best.symbol + " on day 0 and held", value: s.lesson.holdBestValue },
      ];
    });
    const verdict = computed(() => {
      const s = store.state;
      const gap = changeBp(s.startCash, s.you.netWorth) - changeBp(s.indexStart, s.index);
      const points = MONEY.format(Math.abs(gap) / 100);
      if (gap === 0) return "You matched the market at 0.01% precision in this simulation.";
      return gap > 0
        ? "You beat the market by " + points + " percentage points in this simulation."
        : "The market beat you by " + points + " percentage points in this simulation.";
    });
    const drawdownText = computed(() => {
      const p = store.state.performance;
      if (p.maxDrawdownBp === 0 && p.peakWorth > p.troughWorth) return "Less than 0.01%";
      return MONEY.format(p.maxDrawdownBp / 100) + "%";
    });
    const drawdownNote = computed(() => {
      const p = store.state.performance;
      if (p.peakWorth === p.troughWorth) return "No fall in the recorded values.";
      return "Day " + p.peakDay + " (" + money(p.peakWorth) + ") to day " + p.troughDay + " (" + money(p.troughWorth) + ").";
    });
    const cashNote = computed(() => {
      const delta = store.state.performance.cashDifference;
      return delta > 0 ? "Finished above keeping your starting cash."
        : delta < 0 ? "Finished below keeping your starting cash."
        : "Finished with the same value as keeping cash.";
    });

    const racePlayers = computed(() => store.state.race.map((r) => ({ name: r.name, short: r.isYou ? r.name : r.name.split(" ").pop(), isYou: r.isYou, worth: r.worth })));
    const open = () => { if (!dlg.value.open) dlg.value.showModal(); };
    const close = () => dlg.value.close();
    async function replay() {
      close();
      store.selected = 0;
      store.recap = null;
      store.tradeMsg = null;
      const params = new URLSearchParams({ seed: String(store.state.seed), name: store.state.you.name });
      await callServer("/api/new?" + params);
    }
    const newGame = () => { close(); emit("new-game"); };
    expose({ open });
    return { dlg, title, savedNote, lessonRows, verdict, drawdownText, drawdownNote, cashNote, racePlayers, open, close, replay, newGame };
  },
});

/* ---------- The app ---------- */

const App = component("app-tpl", {
  setup() {
    const start = ref(null);
    const results = ref(null);
    const s = computed(() => store.state);

    const dayText = computed(() => (!s.value ? "Day 0 of 30"
      : "Day " + s.value.day + " of " + s.value.numDays + (s.value.gameOver ? ", game over" : "")));
    const meterWidth = computed(() => (s.value ? (100 * s.value.day) / s.value.numDays : 0) + "%");
    const indexBp = computed(() => changeBp(s.value.indexStart, s.value.index));
    const ringPct = computed(() => (s.value ? Math.round((100 * s.value.day) / s.value.numDays) : 0));
    const initials = computed(() => (s.value ? s.value.you.name : "You").trim().split(/\s+/)
      .map((w) => w[0] || "").join("").slice(0, 2).toUpperCase() || "YO");
    const greeting = computed(() => {
      if (!s.value) return store.inBrowser ? "Starting the C game..." : "Connecting to the C server...";
      const name = s.value.you.name;
      if (s.value.gameOver) return "Game over, " + name + ". Open the results to see how you did.";
      if (s.value.day === 0) return "Welcome, " + name + ". You have " + money(s.value.startCash) + " and " + s.value.numDays + " days. Pick a stock to begin.";
      return "Welcome back, " + name + ". Here is your portfolio on day " + s.value.day + " of " + s.value.numDays + ".";
    });


    /* ---------- Landing page data (recorded seed 1, or the live game for the banner) ---------- */
    const seedStocks = SEED1.stocks.map((st) => {
      const h = st.history, last = h[h.length - 1], bp = changeBp(h[0], last);
      const lo = Math.min(...h), hi = Math.max(...h);
      const spark = smoothPath(h.map((p, d) => [3 + (d / 30) * 90, 3 + ((hi - p) / (hi - lo)) * 22]));
      return { ...st, last, bp, dir: direction(bp), spark };
    });
    const seedMango = (() => {
      const h = SEED1.stocks[2].history, lo = Math.min(...h), hi = Math.max(...h);
      const x = (d) => 16 + (d / 30) * 528, y = (p) => 40 + ((hi - p) / (hi - lo)) * 168;
      const pts = h.map((p, d) => [x(d), y(p)]);
      const line = pathFrom(pts);
      return { line, area: line + ` L${x(30)} 224 L${x(0)} 224 Z`, last: h[30], bp: changeBp(h[0], h[30]),
               events: SEED1.mangoEvents.map((e, k) => ({ ...e, x: x(e.day), y: 36 + k * 16 })) };
    })();
    /* Banner number: the player's own game when there is one, else the starting cash. Never invented. */
    const started = computed(() => !!s.value && (s.value.day > 0 || s.value.trades.length > 0));
    const bannerWorth = computed(() => (started.value ? s.value.you.netWorth : (s.value ? s.value.startCash : 1000000)));
    const bannerLabel = computed(() => (started.value ? "Your net worth" : "Starting cash"));
    const bannerNote = computed(() => (!started.value ? "Everyone starts with the same."
      : s.value.gameOver ? "Your game is over. Day 30 of 30." : "Your game, day " + s.value.day + " of 30."));
    const bannerSpark = computed(() => {
      if (!started.value) return "M4 24 L196 24";   /* day 0: everyone is flat at the starting cash */
      const w = s.value.race.find((r) => r.isYou).worth;
      if (w.length < 2) return "M4 24 L196 24";
      const lo = Math.min(...w), hi = Math.max(...w);
      return pathFrom(w.map((v, d) => [4 + (d / 30) * 192, hi === lo ? 24 : 4 + ((hi - v) / (hi - lo)) * 40]));
    });

    /* Ticker: each stock with today's move, repeated so the scrolling loop has no gap. */
    const tickerLoop = computed(() => {
      if (!s.value) return [];
      const one = s.value.stocks.map((st) => ({ symbol: st.symbol, price: st.price, bp: dayBp(st) }));
      return [...one, ...one, ...one, ...one];
    });

    /* Sidebar: links to each section, and the one you're looking at is highlighted. */
    const navOpen = ref(false);

    /* Theme button: light or dark, remembered in this browser. index.html sets it before the page draws. */
    const theme = ref(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
    function toggleTheme() {
      const root = document.documentElement;
      if (!reducedMotion()) {
        root.classList.add("theme-fade");
        setTimeout(() => root.classList.remove("theme-fade"), 350);
      }
      theme.value = theme.value === "dark" ? "light" : "dark";
      root.dataset.theme = theme.value;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.content = theme.value === "dark" ? "#0b0b0c" : "#ffffff";
      try { localStorage.setItem("arena-theme", theme.value); } catch (e) { /* ignore */ }
    }
    const exampleGameShot = "url(data:image/jpeg;base64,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NAGlRWWbq6HZf1/xpPtl16L+tAGrRWT9tuv7q/rSfbbr+6v60Aa9FZH226/ur+tH226/ur+tAGvRWR9tuv7q/rR9tuv7q/rQBr0Vkfbbr+6v60fbbr+6v60Aa9FZH226/ur+tH226/ur+tAGvRWR9tuv7q/rR9tuv7q/rQBr0Vkfbbr+6v60fbbr+6v60Aa9FZH226/ur+tH226/ur+tAGvRWT9suv7q/rS/a7r0X9aANWiswXV16L+v+NOFxdHsv5H/ABoA0ahlmWMY6t2FVd1w/BbH0p6RBeepoAWJTy79T1qfFAFOxQA00hGRinikIoArI5gba33T39KuAgjIqBlB61X2PHzEce3agDQorPM1yP7p/Cmm5uvRf1/xoA0qKy/td16L+v8AjSfbLr0X9aANWisn7bdf3V/Wk+23X91f1oA16KyPtt1/dX9aPtt1/dX9aANeisj7bdf3V/Wj7bdf3V/WgDXorI+23X91f1o+23X91f1oA16KyPtt1/dX9aPtt1/dX9aANeisj7bdf3V/Wj7bdf3V/WgDXorI+23X91f1o+23X91f1oA16KyPtt1/dX9aX7bdf3V/WgDWorJ+2XX91f1p32u69F/X/GgDUorMFzdHsv6/404T3R7L+R/xoA0arSzY/dx8t/KoP38n32wPbipUjVBgUALGmxcVL3oAp3agBppjqGUg1KKaRQBDFNs/dS/gfWrdVXQMMGocSx/6tuPQ0AaFFZ5nuh2X8v8A69NNzdDsv6/40AaVFZf2u69F/X/Gm/bLr0X9aANaisn7bdf3V/Wk+23X91f1oA16KyPtt1/dX9aPtt1/dX9aANeisj7bdf3V/Wj7bdf3V/WgDXorI+23X91f1o+23X91f1oA16KyPtt1/dX9aPtt1/dX9aANeisj7bdf3V/Wj7bdf3V/WgDXorI+23X91f1o+23X91f1oA16KyPtt1/dX9aX7bdf3V/WgDWorJ+2XXov6077Xdei/r/jQBqUVmi5uj2X9f8AGnCe6P8Ad/KgDQqnLL5p8qPp3NRlZJP9Y2R6VOqhRgUAOVQowKkFIBTqAFFLSCloA//W+7KKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAZJ9w/StWsqT7h+latABTadRQAw00in0mKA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38P/AMRSfadR/wCeMf8A38P/AMRQBokU0is/7RqP/PGP/v4f/iKPtGo/88Y/+/h/+IoAvbaTbVHz9Q/54x/9/D/8RR5+of8APGP/AL+H/wCIoAu7aTbVLz9Q/wCeMf8A38P/AMRR52of88Y/+/h/+IoAu7aNlUvO1D/njH/38P8A8RR52of88Y/+/h/+IoAu7KNlUvO1D/njH/38P/xFHnah/wA8Y/8Av4f/AIigC7so2VS87UP+eMf/AH8P/wARR52of88Y/wDv4f8A4igC7so2VS87UP8AnjH/AN/D/wDEUedqH/PGP/v4f/iKALuyjbVLztQ/54x/9/D/APEUedqH/PGP/v4f/iKAL2yjbVLz9R/55R/9/D/8RR5+o/8APKP/AL+H/wCIoAvbaXbVDz9R/wCeUf8A38P/AMRS/aNR/wCeMf8A38P/AMRQBoBacBWd9p1H/njH/wB/D/8AEUfatQH/ACxj/CQ//EUAagFOArLGppH/AMfkbQ/7R5X8x0/HFaisrAMpyD0IoAWlFGKWgAooooA//9P7sooooAKrWlna2MRgtEEaFmfA/vOSzH8Sc1ZooAw5PDWgy6kNXktIjcghvMI53Do3pkdj1qzc6Npd35/2mBX+0qqy5/iCfdz9M8Vp0UAVZ7K1uXiedA5gffGT/C2CuR74JFL9jtftn9obB52zy9/fbnOPpmrNFAGPqnh/RdbZH1W2Scx5ClhyAeoz6H06Ut/oGj6nDFb31ujpB/q16BeMcYxjjiteigDPh0rT4HhkiiAa3QxxHnKq2MgfXAqnD4a0G31E6vDaRrcklvMA5y3UjsCe56mtyigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigBkn3D9K1aypPuH6Vq0AFFFFACEgDJrOdzMcn7vYVPdN8ojH8R/SoKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAEIDDBqSGQq3lucg9DTKawyKANHFGKZE/mRhvUVJQAmKz725kjK29vjzX6E9FHdj/T1NaJ4rDtT5zyXjdZGIH+6pwP8AH8aAJILaOAEjlm+8x5JPuasUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAdeDVLLaa3nQ/6nq6en+0v9RV2jrwaANFWDqGU5B5FLWVpbFFktD/yybC/7p5H5dPwrVoAKKKKAP//U+7KKKKACiiuY8T+KLfwzBE8lvcXc1wxSKC2Te7kKWPHHAAyaAOnorwo/EPx3dXcMy6NPaWwmQSRG3nlmMW7DncFVFwOcDca9d0XXdP1+3e408v8AunMciSI0bo4wdrIwBBwQfpTsBsUUViWGu22oavfaPEjLJYGMOxxhvNTeNvOeB1zSA26K53SvE+m6npkmrM32eGKaSFmmKqMxOUJznGCRxUmoeIrGwksFGZl1CcQRPGQVyUZ8k56YU9KAN6iub1fxVpOkPHC7iWWS4itjHGyl0aZgqlhnIGTzVm01y2mjkkvdltsmkiXfIh3eXnLAqTjgZIPI7igDboqkNR082f8AaAnj+z4z5u4bMdM7s4pE1PTZInnjuImSMBmYOCFBGQSc8AigC9RVe2u7W9hFxZyJLG3RkIZT+I4qxQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAMk+4fpWrWVJ9w/StWgApDS02gCncf61fof6VHT5/9av0P9KZQAV574x+KXgnwLdRWHiC7K3My70gijeWQr/eKoCQODycdK9Cr5l0W6vLT40+Or+ysxqGoQWtgLS3LrGzoYhvVXfhQWwSemaAPdvCvi7w7410lda8M3K3VuWKFgCCrDqrKwBUjPQiukr4yX4jv4c8OeMtY8P6P/YusR3tvHcq863Maz3DbDJ8o2DaOTjIJ612l5/wmvww8S+HXuvEFxrdvrV4tldQXKpw0gyJYdoBUKeo5GKAPefD/ijRPE4vDospl+wXUllPlWXbNFjevzAZxkcjj3o1XxRomi6rp+i6lKY7nU3eO2Tax3si7mGQCBgeuK+RbLxRrnhrwp4ih8OzLa3WqeNrjT1uWAYQCbbmTB44Axz610fiDw5rvhj4p+CbPVNbn1eKS5uWT7UE81HEQDEMoGUbI4PQjrzTA+t6K+FB49+J3imHUvFejy60k8F1KlnBaW8LWCrE2AkxZg7E/wARxxnivUNQ1fx94p+JemeFrfUJtEivPDyXt3FGql45TKQwTeDtcHC5OcDPGeaQH03XlXib40/DrwfrUvh7Xr14ruFVZ0WCaTAcbhyiEcg+tZfwh13xDdXWv+E/EV2dQk0O++zxXTqFkkjddy79vBYeteZz6j420749+JG8FaZBqUjWdmJVnmEIRdgwQSDnJoA9uHxb+HreGU8Xx6kj6fJOtsJVVyRKx4RkC71PfkDjmvRxzzXwlYazqOk/D7XvENqTZavP4njiv4VVPKikEihkj5YMMHluCT+Z9cll8YfEj4i694estcn0Sy0EQRxx2ip5kskqFzJIWBO0YwB0I/UA+kaK+SPF3j3x5p3h7w54aGoLeX2p3NxBc32jKk0jpb4+WNW2osrAjd6EHHpXbfCHWPHL6/qOha/HqUumxxpLa3GqRJHcKx4eNzGSGBzlSecZoA7fxh8XPAfgTVk0TxNdvBcyQidUWGWTMZZlByisOqmuh8I+MvD/AI50xtY8NTNNbrIYizRvGdygEjDhT0I5xXz/AONn8Yp+0RbnwPHZy3n/AAj43Lel1j8v7S+SCnO7OMfjW5448S+NNO0PSdH8QXn9n6tqFzIGg0OFriaaGMZIhMn3CAQWYj6d6APo2ivkDQviB4tXwV45spbq987Qo1ezmvkRLxBLGWxKF+UlSvB9D+AueI7/AOIXhn4R2/ittfmuNQ1OTTyrGNFSAS43KoA5DbhuJ5OO1AH1nRXy19j+IR+J8/w0Pii7NtPpg1M3HlQidGEpiMcZC7VUkgnjoMDuTiQ+MfiX4h+Fel3Vjcyy3S6lLa30ln5SXk0ELMMwK/yl8AZwM/rQB9gUV4v8G/EUmrWeo6Zdand309lOAYdRt/IvLdHXKpNjh84JDAV7OelAC0V434c1JnksL27u7z7TfxzMytua3c4dgq5O1CgXI2j69ax/C2qalcQxfZZr3cunSTXZuZCysWX928W5ifvA8jAxTsB75RXmPgANPBb3cyal5j2ys0l1KzwuWC5Kgu3J6jgcV6dSAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKq3t7Z6baSX+oSpBBCpeSSRgqqo5JJPAAq1XyF+0D4j1Pxn4i0/4GeEXzPeukl+69EjHzKrY7ADe3sF9aAPpDSPHvgjxBejTdD1ezvLhgWEUMyO5A6napJ4rX1rXtE8OWR1HXruGzgBx5kzhFz6AkjJ9q+IvAHhrS/B/wC1PN4a0ZNltaWQRB3J+yRlmPuzEk+5qb4gafbfET9pu38E+MZnXS7aJRDDuKByYfNIB7F3OCRyQMDtTA+ufD/xG8CeKrk2Xh7VrW7mHPlxyDeQOpCnBI+ldpXwN+0X8NPBHwz0jTPFXgZTpeordqiJHK5LAKzbwGYkFCByOOee1fbnhfUptY8Nafq9xgSXVrDM2OmXQMf1NIClrXjnwZ4cuxYa/qtnZTlQ4jnmSNtpyAcMQcHBrI/4Wx8Mf+hg03/wJi/+Kr5D+O9t4ZvP2htKt/GTKmltZR/aSzFAEBlP3lwRyB05PSrmg6f+yD4g1dNGs45YpZG2RtPJcxo7HoAzNgZ7bsUAfa+s+JPD/h6zTUNevYLOCRgqSTyKisxBIALEAkgE1HoXinw34nSSTw5f298sJAkNvIsgUnoDtJxmvkj4kWk/xY+Nml/DmGNzo2iL5l0cHYxADON3fjbGPQk079jhVTT/ABCi8AXMIH5PQB9p0UUUAWLX/Vfif51ZzVW1/wBX+J/nVjNAA33TWHp3/IPg941P5itt/umsXTv+QfB/1zX+QoAuVgeJvE2jeD9Gl1/X5GitYSod1RnI3EKPlQE9T6Vv1heKOfDOo/8AXrN/6AaAPNdL/aC+Eur3kVja6qFedgkZlhmjQseAN7oFH4mvZ6/O9D4yf4F6QviiGyHhNZYTNLbFjfCPzzggPhAdxwdvOPxr6r8F+ItV1D4qeLtCu7hpLOwXTzaxHGIxLAWcr35PJzQB7LRXx1pPxD8XXPhfw9qT6jIzXniz7DLJ8vz2xdgIzx93AHvXsOo+I9Vj+OeneF4blhZSaTLcSQDGDIJMKx75wKAO/wDFfjDw54J0s6z4nultbfcEBILFmPRVVQWY8dAKwfCPxT8E+N5p7XQLstcWyeZLBLG8UgT+9tcAke4zXnvxTWGT4t+Aob8A2xnvWw/3fNWJfL6993T3rKfxIbz4wWVp4m8NtpupyWd0ltdC7SQPAqsTujjHQ443HIoA6mD9o74PzuqjVGUOdod7edUz05Yx4H1NdJ4p+MPw+8GXsGn69fFJLmAXEXlxSShomJAYNGrDBwa+RPDetfEO3/Z2ksbfRraXRDBcpJetKGlWN5nEjiE4yyEnb83YGu1aDxBp/wATPDNt8NVt7h4/CsSxHUSyqYd55by8kP046daYH1T4Q8a+HfHWmvq/hmZpoI5TCzNG8Z3gBiMOFPRhzjFdVXNeE28WPpAbxpHaRX29srZlzFt/h5fnPrXS0gCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigCG041KYf9M4z+r1rise1/5CUv/XKP+b1r0AOooooA/9X7sooooAK4fxM6ReJfD8khCr9pmXJ4GWt3wM+p7V3FZ+p6Vpus2psdVgjuISQSkihhkdDz3FAFi585rd1tHVJSp2M43KD2JUEEj2yK4/wy6SeJfEEkZDD7TCpI6blt48j6ipP+FdeB/wDoGQfka6TTNK03RrUWOlQJbwgkhI1CjJ6njufWgDQryW38Jy6p411y9u5b60jZrbymgleFJMRAMcrgNg8e1etUUAfO2n6HeaZY6ZPq9ncXVhZ6hfNPC0bSud7MIZmjIJcDk5weua0NM0bU1ewuLe0mgtH117mCEoQYYDC65Zf+Wal8nBxjPvXvNFO4HzPbaPJHYaVpcmkXB1W01aKW7uvJOGXz8tJ52PnVgQepxjnGK3rbw7d3eo2cWoWUjwDXr+Zw8ZK+WwkKO2Rjaxxgng171RRcD59uvD95bLOP7Pkl06215rhrRE4eAwqAyIcB1EhzgcE59KoR6fZagfEkMNjdW0BurKVYYIlaRMKG3NAeCufmZME4PTNe/ato2m65a/YtUj8yMMHHJUqy9GVlIII9Qaj0fQtK0GF4NLi8sSNvdizOzt0yzsSzHHqaLgcl8OxfCzvPtVqkEZuMxSrA1sZxtXLtC3KnPGeM4zivRKKKQBRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAyT7h+latZUn3D9K1aAENIaKQ0AU5/9av0P9KZTpv9av0P9KbQAV5p4w+FHhXxnqsWvXhubS/iTyxc2UzQSMnXYxXqP1969LrCs/ENlea5d6AgdZrQKzFgNrBgD8vP8ORnPqKAOM0f4O+AtF03U9HtrVpLXVwguo5XZw/ljAbJ+YNk7ic53c9areGvgx4P8M6xBrkbXd5PaKVtftk7zLbqRgiJW4XjjvXbaZ4p0vU47ydG8qKymMLySkKpIAO4HP3TngnFbEN/ZXIjNvNHJ5qlk2sDuAxkjB5AyM4oA4KT4UeC7jQ9T8O3Vu0trq15Jfzh3ORPJgl0YYK4KjGKytH+Cvg/SNWsteMl7d3unuWhnurh5WAK7dnzcbACcAAc16bNq2lW6LJPcworsUUs6gFgcEDJ5IPBFSTahYW9wlpPPGksv3EZgGb6AnJoA8o1T4F+BtV1S41B/tcMV5L511aQXDx2075yWkiU4OT1xiu5j8GaFF4pj8YRIy3kNl9gTBwgh378bemc9/SumeaKN1jkYKzkhQTySBk49eOapzatpVsnmXFzFGoLDLOoGVO1up7E4PoaAMnQ/CWj+HtT1LV9OVxNqswnuCzZBdRtG0dhim2PhDRtP8U3vjC2Vxe6hHHFMS2VKxDC4XtW3dajZWdg+pzyKIETzC+RjbjOQe+e1VU17RXtIb43USxXH+rZnUBj6DJ5I7igDiJ/hH4OuNOvtLkSbytR1H+1J8SHJuNwbIPZcjpTPFXwi8KeK9YPiCZ7uyvXjEUs9lO0DSoOiybeGGOPXHFei397Hp9m95KrOqDO1BuYnoAB6k1iDxPAttcy3VvNDLa7N8LbCx8zhMFWK4Y8deO9AHOX/wAJfA994WtfCAtTBa2LCS2aF2SWKTrvWQHduJJJJzk9a0fBvw90HwQbmfTWnuLm8Kme6u5Wmmk2DCgu3YdgK27TxBa3gtlhR/MuC42cZQRkq7Ng4wGGMgnJIxWxcXFvaQtcXTrHGvLM5AA+pPFAHOt4Q0Z/GK+Oir/b1tPsQO75PK3mTG313HrWf4y+H+g+NzaT6m08FzYsz21zaytDNEXGG2uvZgBmuxt7m2vIVubSRZY2+66EMp+hHFZkniDS11CHTIpVlmlkMRVGUlGVGf5xnI4U/jQB53bfBHwNZi/FuLof2pam1vM3EjecDyZH3E5k/wBr3PrXVax4C8P674ZtvCV+shs7QwmMK+G/0fGzLd+nPrXRx6xpM3mGK6hbyiFfDqdpJwAeeCTxzVwTQmY24dfMChiueQDwDj0OKAOe/wCES0f/AIS//hONr/b/ALH9hzu+Tyd/mY2+u7vXISfBrwVJ4fi8PIk8aW1y95BNHKyTxTSElmSRcEdenSvSf7R0/wC2f2f58f2jGfK3Dfj125zTYdT024uPssFxE8uCdiupbAODwDng0Acx4P8AAeh+ChdS6a089zfOr3NzdStNNKUGF3O3ZRwBXa1h6tr9jou+TUCEijiMrOWXsQMBc7iTn0x261bGr6UWijFzDunGYhvXLg9155/CgDHs/B+j2N2LuHzTs3+VGzsyReZ9/Yp4Gf8A9VSQ+E9IgS3SEOv2a3a1UhuTE4AKt69Mj0Nbt1d2tjCbm9lSGNeruwVR+J4pi39i6hkmjIKeYCGHKD+L6e/SgBbGzh06yh0+2yI4EWNMnJ2qMDJ+gq1VNtR09VDtPGAyhwSwwVJADDnoSQAafa3tnfRmaylSZAdpaNgwyOoyO9AFmiqSalp8l21gk8ZnUZaIMC4Huuc0ltqem3khhs7iKVwoYqjhiAehwD0NAF6isWPX9MuNSj0y0lWZ5FkYmNlYL5ZUENg8H5hVeTxJZDxCnh2Iq82wySHeo2DnA25yScZwBwOaAOiorEuPEOlRafLqVvKtxHCQH8llYgkgY4OO9Oi13TmhnuLiRYI7eZoWaUhRuXHQk9DnigDZoqp9vsSpfzo8BPNzuGNn97/d9+lDX9iil3mjACeYSWGAh6N9PfpQBboqvbXVreQi5tJEljbo6EMp+hHFc/YeKrW/uoYRBLHFclhbzOF2SlAScYYsMgEjcBkDIoA6iiuf1DXXtNRGmWtpNdSmPzT5ZjAVSdoyZHXqR2q5qesWGjWP9oao4hjyq/MR1Y4A6/nQBqUVkLrVh+9eeSOOONgqyNIm1soHyMHjj1xwM9Oang1bS7qZbe2uYpJGXeqq6klT/EADnHvQBoUVTh1HT7meS2t545JIvvorAsv+8Acj8aW01Cwv1ZrGaOYIcMY2DYPocUAW6K5hvF+h/P5Uwk8q4W2k2kfKzdzz9339j6Vsf2rphszqIuIvs4/5a712en3s460AX6KhiuIJ4RcQOrxsMhlIKkeoI4rOOv6EEaQ3tvtXaGPmLgbuVzz37etAGvRVKbU9Otpo7e4uIo5Jf9WrOAzf7oJyfwqlqOv6ZpsM0kkqu8K7miRlL4BAPy57ZFAG1RVOXULCBZGnmjQQgGQswGzPTdk8Z96oTeI9EgmtYHuY83hIhIYENgdjn8B78UAbdFY0Ovaa9mb+5kW3jE0kOZmVctG7RnknHJU49q03uLeKH7RI6rHgHcSAuD056UATUVlprejSsixXcDGViiASKdzDqBzyR6VYbUdPW8GntPGJyMiIsN5HrtzmgC5RVZb2zZI5FlQrKdsZDDDHk4U9zwelMtdQsL5nSynjmMZw4RgxU+hweKALlFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAB6V+eXhS1+N/gbxnq/iy38LyaleajK4+0XAOVQuSQu1hgNx+AAFfobRQB+Yll4w+J0fx4uvEsOhBteeLbJp/zYVfIRc/ez9wBuvevY/iZcfDrx14x0rwt8QYLrQtde1hf+0IyiRKZI/M8tixJIV8qDjIbvX0tB8MfC1v4/l+JUaS/wBqTJsZt52Y2CP7n+6oqLx/8KfBXxLhjTxRbF5YQRFPGxSVAewYdR7EEUwPhv44eAvBXgvw5bpb63Prmt3NwioZphIY4ArbsKpOAW29Sc9u9fYB+Jvgv4Y6NoPhbxld/ZbySygXZsZtoVAm5yoO0bgRk+h9Kz/CP7N3wx8H6pHrNvBNeXELB4jdOHVGHQhVCqSO2QcV0Xj34LeB/iPrNrrviSKVp7VRH+7faJEDFgjjByMk9MHnrQB438Sda+F918aLTw38RNCjbzYY/K1Sa5dY9hDMgMYwu3zMqSTj14rmv2qIfhtD4SsU0VbJdUFwohFoED+Ttbdu2fwZxjPfp3r6h8d/C7wZ8RrKKz8TWvmGAEQyxkpJGD1CsO3scj2rz/wt+zP8LvC2qR6vHBPeywsHjF1IHRWHQ7VVQcds5oA9Z8Gi/HgzS/7Vz9q+wwedu6+Z5a7s++c18rfsdf8AHj4i/wCvmL+T19oEAjFef+Afhl4W+G0d3F4YSVReury+Y5flc4xnp1pAeg0UUUATW3+r/E/zqxVa3/1f4n+dWO1ACN901j6d/wAg+D/rmv8AIVrN901k6d/yD4P+ua/yFAFyue8U+GtP8XaJNoGqPKkE+N5gcxv8pBwGHODjn1FdDUU00NvE09w6oijLMxwAPUk0AeIab+zr8NdOkgLx3VzFbMHjt7i4keEMDkHy8hTz2PFdT4k+E/hLxPro8RXguILpoxDM1rM8InjHRJQhG4dvpxXXXHibQrVLeSS6iKXUnlxMHUqSASec4wMY+uB3rUvLu3sLWS9um2RxKWYnsBQB434g+F3hrR/hvceFdE0iXUoVuPtMNqk4ilWVnGXjlbAQoCSPbjvXA/DXwH4mtfibB4pvdGudMtoLCWCWa9vEvJ55XYbcsGJwFGAOAMV9AReLLa40y11C2t5nkvHZIrfCiQlN27OWCjG0k5P61rafrFtqFi98qtH5RZZEfAZGT7ynBIyPY4PUUwMXxp4G8OePtLXSvEURdY3EsUkbFJInHRkccg1ymg/BfwdoGsweIoWu7i/t0kQXFzO0rssi7CGLdQB90DAGTXaWHiN72y/tKWxuIIDEJUZtjlw2CAFjdmyc9CK0dF1aLWtPXUIo3iBZ0KSY3AxuUYHBI6qe9IDlrL4a+GNP8Bv8OLdJf7MeOSMqXJfbKxdvm+pNWLD4f+HdN12y8RWqyC5sLBdNhJclRApyAR3PvXVWmo6fflxYzxzGM4fy2DbT6HBOKH1Cwju1sJJ41ncZWMsA5HsucmgC5RWLpev6Zqo228iiXLjymZd+EYoTtBJxkVaj1bSpTKIrmJjACZcOp2Add3PH40AaFFZj61o8cQnku4VQuUDGRQNw6rnPX2rSBBGR0oAWiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAILb/kJS/9co/5vWuKx7b/AJCUv/XKP+b1rigBwpabTqAP/9b7sooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigBkn3D9K1e1ZUn3D9K1e1ADaaadTDQBTm/wBaPof6UlLL/rR9D/SkoAK8z1XQdeGo3ms6OgFyZwIiWADRSQJE56/wuobB67eOtemUUAeXr4YvNNL/AGW386C3vIZUh3LmWOO2WLIyQNwf5vmIyR9KkfRtbjtJNZ022EV2Ltp4LYsowkiCN1Yg7RuwZCASM+9emUU7geVah4Vv7J4EtVnnhWz+zMIfI3b9xZ2bz1IxITyV5yOQaluNB1W0ubcabbyOwito3eRoZYmER58wOFcMvJDIOTzivUKKLgc1r1vem6sNSsoTcfZZmZ40KhirxsmV3lRwSOCRxXCx2uoWOr6fJe2BmlL6jP5KshYLJKhUqWIUnDDuOM/SvX6YY4y4lKgsoIBxyAeuD74oA5PTdHvIvCculTIscsyzlY8grH5rMypkcfKGA4444rCXT9SiEd1NpbXIksUtfJLRZidC27OW27JMjJUk8DIr0yii4HPRR6po3hmKC3j+2XdvbogUMF3uqgfebAxnnmqHh60mNncjV7OXz5/mnafyiJiRjaoR3AVQMAHHHrya7CikB5zLpviKxSK70uMJNN/rEjEe2JVx5UXzceWoLbivJY5FdH4ng1C409E0+PzWEqM4Cxs4UHJMYl+TcDjGf510dFAHI+ENP1CwsbpNQR42luZJEEhQttYDBPl/KDnOQO9cvY6JrMUmlW66eqSad5okuGZNshaJ1DDB3EOxBbIBBPfk16tRTuB5Jp/h7Ubidv7aieC3bT5LeRn8hERyyEeWsXRRglSxz9O/S+CFu7uxfX9Rx595tGR02RDYuPZjucf71dnJFHNGYplDqwwVYZBHuKcqqqhVGAOABRcDzf8AsbUvtH2D7J839ofa/tuUx5fmeZjrv3bf3eNuMd8VPYeHru1h01hAElhv55pWBXIjkEwBJzzncvH+FehUUXA4TxTomoapNcm0jDCTT5IVJIGZCwIHPrjr0qjqWn6tPqaX+n2UkbzCHeJDA8OEbJEikllZexjJya9JoouBzHiG0upLiyv4IDdJayMzwgqCdyFQy7yFJUnuRwT3rkZ/DGry2ULW8QiaeedJYgy/urW5bLjIOCRgHAzyTivVaKAPKl8Kam2nXttPEHxJDb265XBtopvMB64HDEEHn5fpXaabp0tnrd/ciMJDOIShGMEqpDcD8OtdDRRcDy6LSNfk162uZoHRYbyWVyvkLDsZZFVl2/vWZsjdu754p9r4W1CLStLtYYhBNFaTQzOCuUaSMAZI6/NzxmvTqKLged6Npt+NasLp9O+xR2lnJbyNujO5iY8BQhJK/KcE4PsKu63oV9qN7ftbAILjTxAkhIH7zc+QccjgjJrt6KLgeX3mj6pqaXE9tYGy/wBGjgERaPLssgbPyMV2oAQCSCcnirLaPqdrfDUntTcpHeXEnkqU3FZVULIu4hcjBGCQcE16PRRcDyuTwtqrWlqscQTzpZo7iIMMR208vmFfQ7QNuB/eOOKfbeGdQj0m8iv4HlYNFBbrG6hzBbMGjZS2V3ZJba3Bxg16jRRcDmfDVtqMenypqaeWzysVyqLIUIGGkEXybyc9O2O9c9pmma0E0rSbq2McektuabchWXZG0abADu+YNk7gMYxzXo9FIDz3XtOn1UC4m0fzppbYIriRA8MmSQGJYYCk5DJk9eK2Nb02/uvC4sQPtFyixE8gb2jZWbBOBk4OM4rqqKAPO20S/utXF7LbbYm1CK52uUJCLaeXkgEjIfjA+o45otPDl5bm0aKBY2j1K5mZl25EUgmCH6HcnH6cV6JRTuB5LovhfUoBDbX8Vw7WtvLEWZ4EikLrtIUxp5pD9ctgg8nJro/CVjqlnLMt3C8UAjjSMziHzsruypaHhkUY2k89a7eigDzmfQr6ae4tXtd0b6lDdByU2tGNueM5ypU5BH0zVfU/Duqm4nuLRHWNdRFyqQ+VuZDbrGWUSApkPk4bHcjnFenUUXA5fw9pk1ho0sDpIjyvJJslMZYFyf8AnkAgz1wOBnrXP6b4XmgTTxPaoPJ0preX7pxKfL4PPPRuenXnmvSKKQHjWoaB4mm0tdPW3cv9jt41MXkAF41+YSu+X+Vvu7OPfrXRXvh6+l0vW44YQJ72YtEw25ZdkYByfQg8GvQ6KdwPLLjw5rUVgLFFeT7NeC585DF5lwrBuSJAV8xCR94BTgYx2s2Gh39nJZXwt5n23kssiSND5irKhTdhNiAZ5IXJ5J5NelUUXA47xRp085tp7GCV5IWchoDFuUuOcpN8jBu/OR2pL/TNSvPBY0uWGP7S0UatHHhUBBXcF7AACuyopAed6l4cuZX1SS0t1zcPbNCRtGfLK7iOeMY74qKfRtSa4msFtNzS363S3uUwqB1bB537go2AAYx3xmvSaKdwPOF8M6o9/c2v+rtIVnezfI4kuRycDkeWSwHs3FReHtJ1PTZhfS21yZLa0MKo7Wyq5yp2p5SqSPl4ZyMZ6cmvTKKLgNUllBYYJHI9KdRRSAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAqubu0FwLQyp5pGQm4bseuOtZN7J4mXU410+K1azO3zGkkcSjn5tqhCp46ZI5r5/uU04+HrzU22f8JCutbUbjzxJ54VUH8Wzy+3TFYzqcvQ78PhPa7vttrv37LufTUssUEZmnYIijJZjgAe5NMS6tpIPtUcitFjO8EFceuelebfEZrS+0y0Ky28qW9/EJbeWQLHKQD+5duQDyCA3HHNeVTyFtF1m1SOKC1m1S1jtoY2DWyykKXR2GF8vIG/HGelTOryu1jShgfawUua2v6pfrc+nEvLSS3N3HKjRAZLhgVwOvPSni5tzGswkUo+NrZGDnpg989q8P8MaLHqz+IfDk5htpjNbystoN1qmAGTapxkkp+8BxmnW19a6DDazzLJeWdnJP9lWMKgllXfLNMAzBQkY3LGMnvjPBpqq92glgldxjLX9Gr/1957pUE1zb22z7RIsfmMETcQNzHooz1J9K5fxZql/D4Tl1PQpooZ3RDE8xVFG9h3f5QxBwueM4zXmkXia/uI7Oznnllnh1m3glW6ih3orozbQ0eUb1DLgiqlUUXYxo4SVSPPf/M96orwfSfEXiwRaXrd1fmaK71OSxe3MaBdm+QK24DduG31xj8c6nhvxDrGpGHXL3VY42muZ4TpjInSMuFjUjDiT5QSSSOenSkqyfQ0ngJxTbktPXfXTby9PM9kpCQBk8AV4V4L8VeLtX1LT7y8k3wX5l82J2tlVNoJHkqrecSpGGDAnHPFbfi3WdTfxJPoseoLptvb6cboblQ+cxZlIJf8AhUDkLg89elCqpx5rClgZxqeycltf9D1iOWOaMSwsHVhkMpyD9CKfXzPb+JdU0/wdp9rot1NFJa6ULp0jSEIOSFaR5jkrxjai5966K/8AGviSzj8oSZn1mxtpNOG0YSeQrHIo452lg/OePapVdW1NZZbUvaLW7/r7tfQ90d0jQySEKqjJJ4AFRwXFvdRCa2dZEPRkIIP4ivNPiQjR6BptrqEhe1a/to7124DRZ+YvjAClsZ7UzwXHY23jPXbPQQi2Crbttix5SzFTv2gcAkAbsVftPe5TnWGTourf/LdL9T1SiiitTiJLf7n4n+dWKrW/3PxP86sUANfoaytO/wCQfB/1zX+QrUfoaytO/wCQfB/1zX+QoAu1geJoL640potPjEr70JUhGO0MCxUSfJuA5Xdxmt+igDyqy0TWoB9smtpZCuprchHaHzGjMAjJ+UrGDu5IGOnfv2fiDStQ1VbdbOaONYpBK6SoXVyv3QQrKcBuevUCuiooA8xt9E1y30C2jvYjJcQXMsgNqyxyorl+V3sUYnPIJA2n1HOvoOl32mafJaTW7O17JNNJ5kgbYWGFVz1YsOu3IBz2xXb0UwOB8O6RPa6st1BYf2ZAtuY5Y96sssmVKsAjHhQCNxwTnpWro9hqFl4fntSiidpLp0V8FT5krsmcdiCM11NFIDznwvpWsW+tC9vYZYoxaCE+Z5CgOGB2osPRRzjOT/WS+0vUx4kN1YWz7ZZoXkdzE8LKgALYbEqSKBhduRnB9a9Cop3A87s/D19bW2ntHAqzQ3080hyuQkgmwSQeQdy8Dn8q51fD3iO5jkEts6MdOubcqfISPzJAm1YxHzsJBwXP1xXs1FFwPN9a0C+S7triyilaFLU25itxb5ViQek4K7WHBxzwOortdFszp2kW1g27MMSJhmDEYGMFgADj1wK06KQBRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFAFe3/5CUv/AFyj/m9awrIt/wDkJS/9co/5vWsKAH06m06gD//X+7KKKKACkyB1pap3EYe4gcwrJsYkOcZjypGRnnnpx60ATG5txwZF/MU9JEkGY2DD2Oa8juPD0Dzu3/CHWcmWJ3+ZAN3PX7veu28KWKWFlJGmlRaTl8+VEUYNwPmJQAZ7UwOppqujEhSDjg47U6vHPGttrHh7WV1LwyyxtrzJYShjgJOQfLnA9VQMD64FID2FXRxuQgj1HNOrxqAazp0t54X8K3MVjb6DbRt+9jEhnkkVnJckjapxyRzkk1seHvGF9rerR+YBFBNo8N8I8fdkd3DfN1IwBTsB6bRXivh7xL4s8R3Wk2kd3HALnTftk7+UGJYShcKMgDIOPb0zW548j1V9d0BNPvGtlku2QgKGBPlO2TnrwMYPHftRYD06ivJbXxDr5h1vWr6/hgtdPuJ7eJGhLDK7djOVO44JwFUZPrWF/wAJ/wCIdHh1ZL3fcta2KXcDXEH2dtzuY8FASdmcHnB6j3osB7ruUMEJGTyB3p1eE6hea74d8VwalrdzHqDW2kXlyvloIjldjFcAkYyOD165rT8M+JfGl3dwG5ikuYbu2eUl7fyEikChkCvuO5G6ZPPQ57UWA9joryvwV4j1y81Mab4knZLmSAym1ltzEQwIDGKQErJGM46k9DXqlIAooooAKKKKACiiigArwrxF+0d8KPDepPpVzftcTREq/wBmjaRVI6jcMKT9Ca2vjtqmqaN8Jdav9HLLOIVQMvVVkdUcg9sIxOe1fkbZzxW15FcTxLOkbqzROSFcA5KkqQQD0ODmmB+oNt+1R8ILidYXuriIMcb3gfaPrtyf0r37TdT0/WbCLVNKmS4t51DxyRkMrA9wRX5HfF6OyGuabdWNrBZi60ixuHitoxHH5ksIZiFHqT9a+r/2NNU1S40DWdJuCzWltNE8OegaQN5gH/fKnHv70AfaFFFFIBkn3D9K1e1ZUn3D9K1O1ACUw0+mGgCnL/rR9D/SkpZf9aPof6UlABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAVlNoeitqI1hrSA3Y6TmNfM9PvYzWrRStcpSa2ZmyaNpE0E1tLawtHcNvmQopV2OPmYYwTwOTQmj6RHp/9kpawi1xjyQi+Xjr93GK0qKLIfPLa5n2Ok6XplsbPTbaK3ibqkaKqnPXIAAplzomj3lnHp93awywRY2ROilF28DCkYGBWnRRZbBzyve+pXuLS1u7drS7jSWJxtZHAZSPQg8Yqhb+H9CtII7W1soI44pBKiLGoCyDo4AHDD161r0UWQlOSVkzOXR9JSKOBLWEJFJ50ahFwsmSd6jHDZJ5HPNRx6FosWotq8VpCt0/3pgiiQ59WxmtWiiyHzy7mVbaFolnfPqdpaQRXMmd8qRqHbPXLAZOaffaNpGqSRy6law3DQnMbSorlT7ZBxWlRRZbBzyvzX1MOXwx4bnESz2Fs4gXZEGiQhF/urxwPYVmzeEre51+z1eeT9zpyEWtsqKqRsy7S2RyeBwOAK66ik4rsWq01s/6ZBc21veQNa3cayxOMMjgMpHoQeDUGn6Zp2k2/2TS4I7aLOdkShFyepwMc1eop26mfM7ct9Aooopkj4Pufif51YqtB9z8T/OrNADH+6aytN/5B8H/XNf5CtR/un6Vl6b/yD4P+ua/yFAF2iiigAopCccdSe1Vr+8sNJtGv9auYrOBfvSSuqKPqzECgC1RXmMvxq+D0Ehik8Q2hI/uybh+agio/+F3/AAb/AOhgtf8Avpv8KAPUqK8t/wCF3/Bv/oYLX/vpv8KP+F3/AAb/AOhgtf8Avpv8KAPUqK8t/wCF3/Bv/oYLX/vpv8KP+F3/AAb/AOhgtf8Avpv8KAPUqK8t/wCF3/Bv/oYLX/vpv8KP+F3/AAb/AOhgtf8Avpv8KAPUqK8t/wCF3/Bv/oYLX/vpv8KP+F3/AAb/AOhgtf8Avpv8KAPUqK8t/wCF3/Bv/oYLX/vpv8KP+F3/AAb/AOhgtf8Avpv8KAPUqK8t/wCF3/Bv/oYLX/vpv8KP+F3/AAb/AOhgtf8Avpv8KAPUqK8t/wCF3/Bv/oYLX/vpv8Kv6f8AFz4T6pOLay8QWZduAGmCZPoN+M0Aeh0VPHDBKgkiYsrDIIOQQe4NP+yx+p/OgCrRVr7LH6n86PssfqfzoAq0Va+yx+p/Oj7LH6n86AKtFWvssfqfzo+yx+p/OgCrRVr7LH6n86PssfqfzoAq0Va+yx+p/Oj7LH6n86AKtFWvssfqfzo+yx+p/OgCrRVr7LH6n86PssfqfzoAq0Va+yx+p/Oj7LH6n86AKtFWvssfqfzpptR/CxH60AV6KHV4/vjj1FFABRRRQBWt/wDkJS/9co/5vWsKybf/AJCUv/XKP+b1rCgB9OptKKAP/9D7sooooAKhkgSWSOViwMZJGGIHII5AOD17/WpqKAOMk8CaLLI0jTXwLEkgXlyBz6DzK3dI0a00WBre0eZ1ZtxM0skxzjHBkZiB7CtaigArO1DSbDVDA19HvNtMs8XJG2RQQDwRnGTweK0aKAOX1rwb4d8QXIvNTgLSbPLYo7x70znY+xhvX2bIp2peD/DmrTQT3lsC1unlJsZox5f9whCAyf7JyPaumooAwNM8L6Ho8sE2nQeW1tb/AGWM7mO2Ldu28k55Gcnn3qfWdB0vX4Y4dTjLiGQSxsrsjK4BAKshBHBI61sUUAYLeGNDaxu9NeANBfSNLOhLHc743HJOR0HTGO1UbPwR4as2ndIGka5h+zzNNJJKXjznaxdmz1rrKKAOR0zwL4X0i5W8s7c+asbQhpJJJD5bYynzsfl44HQdupp2neB/DOlTGa0tznY0SiSR5FRH+8iK7EKp7hQK6yigDmNG8HeH9AuftemwssgTylLySSbEznYm9m2rx0GK6eiigAooooAKKKKACiiigCnqGn2Wq2M2majGs1vcI0ckbchlYYIP1FfEPiL9jVpdSkm8LausVq5JWK5jLMg9N6n5gPUgH6191UUAfBDfsgeK9RuYm1vxFHIkaJEG2SSMsaDCooZhgKOAM4FfYHw/8AaD8N/DsfhzQFOwEvJI/LyyHq7Ed+MAdAOK7eigAooooAZJ9w/StTtWXJ9w/StTtQAlMNPphoApy/60fQ/0pKWX/Wj6H+lJQAU3eo4JFOrwXXv2bvhn4j1q617Uo7o3F3K00hWdgNzHJwOcDPbtQB7xvT1H506vm7/hlT4S/wDPK7/8CG/wr6D0zTrbSNNt9KsgRDbRJDGGJY7UAUZJ5JwOpoA5qbxkiSzSQWVxNZ20hilukClQynD4XdvYIeGIU9DjODTb3xnHY3V6j2U722nsq3Fwhj2puRZM7SwYhVYZwD+Nc9d+HfE6WM3hywXbE88ssF7HcPE0QmdnO9EwXKFjgZ2txnFGq+B767uNS1CNneSS5gmihaZxFMkUUaskqA7TuKkZI9D04pgdZb+JLq91Kays7CWSK3n8iSffGFBwrE4LBiAGHauqridH8KxQate6vfKwlluzNFtlcLt2IoygYLnIPUGu2pAFFFcXrHgTR9bv31K7lulkcAERzMq8DHCjgUAdpRXnP/CsPD+4t597zn/l4fvXbaVplvo9hHp1qztHECAZGLtyc8seT1oA5vUvG+m6Vp1xqN1HJi2uvsroMbsjBLdfu7Dv+lWdQ8X6bpt9JaXAYLE0CPKSAimfdjJJ/hC5PsRWPfeEri/8WSXU4U6dNEZHXPzG4MZg6enlN19RWdpfhHWV0e3TVhHJdm/huJznIKQBY1I99qA49TTA7xvEOgpp41Z72AWrHaJjIuwnOMbs4zntTf7esGv4rONgyzW73Kyggx7EKgnOe+8HPTFcc/h7V7HVW1m1gS4CXs0yQbwuUliRN4JGAwYHg9ieazJfA+s3FgbbMcTS2t2pCt8qPcXCzLGOPugAqTj8O1AHp2narpmrxGfSriK5RTtLROHAPoSCapS+KPDcEkkU1/bK0QJdTKoK7W2nIzxhuD78VjeFNHvrK7utR1COSOSdYo/3kyysRHu/uKqgDdgdSR1xxVKz8L3kNzZTSxx/uNTvLpzkZ2T+dsPufnXI7fhQB1dx4h0G0hhuLm9t447gZiZpFAceqknkc9qr6t4n0fSYblpp0ea2heZoFZfMKxpvOFznpXnN74U8U/2UNLt1BR4LiLEbomGkldhvYqWKbSPlUjnOfUbh8LakdI1u2Kp59/aJDEcjlltxHgnsN2f50AdvLrWk28cktzcxRCFVaXe6jYH+7uyeM9s9az38WeHkurO0F1E7X+7yCrqVbb6EHueB78Vw0vg7XLaxFhbsZhb3i3qS71WabcrB0dipG9CcqxGCABxjNaGmeHNU0+4sdQWEkrczyTo8odgJ1C78hVUkYyVHrwTQB6ZRRRSA8k8bfGLw74L1L+x5Y5Lq5UAyLFgBAeQCSepHOBXbeFPFekeMtIXWNHYmMkqysMMjDqrDnnmvmT4rfCnxXeeK7jXdCt2vILxg5CEbkbABBBI44yCK9l+DvgnUvBfh2SLWMLc3UvmtGDkIAAACRwT3OKxjKTk01ockJ1HUcZLQ7+716zsNTGnX2YQ0LTJK2AjCP7657FRg/TkdDVe08VaPPBayXcqWkl4N0MM7KkjKThSFJz83Bx15x1qHxfoI8Q6fDaCNZDHdQSENx8iyDzR+Me4Y7g4rA1/w/rFzcanb2UEc0eqwpF5zuFMG1SuSuMkDO5cc7s9OtbnWd6dRsFDM00YCyCFvmHEjEAIf9okjA68io7TVdMv5pLexuIpnh4kVGDFeSPmA6cg9fSuCutA8QC5msoIo3t5dSt73zjJghI2iLrtx97KE9cEe9dX4X0ubSNLNrcKqu088p29xJM7qc+u0ikAmj+KtF1pvItp41uMvmAuvmAIxUkqDnHGfoa0X1nSI4EupLqJYpIzKjl12sigEsDnBUAjJ6c157pHhzXYWstPubaKGO0vZrs3CuCWEhkwoXGQx34Y5xgfgGab4e1SCKxs9fihjsdOsp7WWTzMh1ZUUNggbV2rk5PH82B6gLm2Nx9kEi+bt37MjdtJxux1xnvU9eefD20u2sJNY1B/Nkm2wRSf3oLfKRtz/AHzuk/4FXodICOWWOCJppmCogLMx4AA5JNeGf8NA+D/7W+w+VP8AZ9237Tgbf97bndt/X2r2XWdOXV9IutKZiguYXhLDqN6lc/hmvh//AIUt4/8A7W/sz7J8m7H2jcvlbf72c5/DGfauPETqRt7NHu5VhsJWU3ipWa21sfd0Usc8SzQsGRwGUjkEHkEVyx8X2QiKmKT7SLr7H9n48wyHkHrjbs+fP93n2rb0bTl0jSLXSlYuLaFIQx6nYoXP44rEl8PeZ4w/t8IoX7GYd4+8HL8HHqFyM/hXYvM8SSSbS2NeHX9DuJJ4YLyB3tgTMqyKTGB1LAHjHfNTzarpluN09xEg2CTLMB8hOA3J6EnGa82tfCetXFlbaRdQxWy2NlNaidW3ecZEEYIUDIU43tnnOOvWo7vw34l1eF1vbaKL/QYrUL5gfcySqzHoPlIHH60yT05NU02Ww/tSO4jNsAW84MNmB1O7pgetVT4h0Eaf/axvYPsudvneYuzd0xuzjPtUfiLTzqWiT2EcImLgYj3mPOCDw4BwRjI469eK8/k8NeKZreC8nZ2kt7p5VjWSNZjG8YQFpAmwuDnnH3TjOaAOy1LxdpunfMoM6G3NyrxFSrIHVODnnJYH6V1VeQyeCtV/s8W8CBS1rKhVpA5Ektws2N21R0B6DAPA4r16gAooopAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQA6D7v4n+dWarQfd/E/zqzQBG/3T9Ky9N/5B8H/XNf5CtR/un6Vl6b/yD4P+ua/yFAF2kJAGTS0Y3Oq+p/8Ar0Aeb/FX4l6Z8J/Cb+IL5RNdzHy7WDOC8hGefRVHLH8OpFflH418f+K/iDqrat4ou3uHJOyPOI4x/dROij9T3ya90/a58S3GrfE/+wix8nS7eNFXtvlAkZvqQVH4V8s0wCiiimAUUUUAFFFFABRXuHg34f8AhHUvh+fGniNtTkdtTOnpFp0cchH7pZA5V8HuRwfSsLxr8LtR8NaxrlvpUgvbHQ/IM8+VRlFztEYZM53Bm2sBnBHOKQHllFd3cfDbxhbabJq0tsvkxWMOpNiRC32adtqSbQckZHIxle+KwtY8NaxoNpY3mqxCJNRg+0243KWaIkqGKg5UEg4zjNMDBooooAKKKKACiiigD3D4R/HPxV8L9Rjg817vSWYedZu2QAerRZ+4w9uD39R+sWha3pviTR7bXtHkE1rdxrLE47q38iOhHY1+FtfpB+xp4luNR8Hal4auGLDTbhXiz/Ck4J2j23Ix/GkB9kUUUUgCiiigAooooAKKKKACivL73xl4gn1+90fQILVmsCoMVxKUmnLLu/dDGAOwJ4zXS6j4y0XRvKj1dnhnkiErxKjSNGvcv5YYAA8Z6UWA6uivNNd8dT6fd3iaekU0MGli/ifJO8lyoHB+6QM16BYXDXdjDdOADLGrkDplgDQBbooooAKKKKACiiigBCAwwelZ7p5T7Ox5FaNVbofIG9CP14oAr0UUUAVrf/kJS/8AXKP+b1rCsm3/AOQlL/1yj/m9awoAfSikpRQB/9H7sooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigBkn3D9K1O1Zcn3D9K1O1ACUw0+mGgCnL/rR9D/SkpZf9aPof6UlABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQA6D7v4n+dWarQfd/E/zqzQBG/3T9Ky9N/5B8H/XNf5CtR/un6Vl6b/yD4P+ua/yFAF2gHbIre/8+KKRhkYoA/ML9rHQ7jS/i5PqUiny9Rt4ZkbsdiCIj6jZ+tfM9frh8cfhRF8WvCYgtCseq2JMlq7cAkj5o2PZXwOexAPrX5Sa3oer+HNTl0bXbeS1uoTteOQYI/xB7EcHtTAyqKKKYBRRRQAUUUUAfRPw/wDHegaZ8NH8J3OvX+gXo1Vr3zrGJ5C8RhSPYSkkfVhnknoOK1b/AOJnw+8R6l4l0q8NzYWGuWtnGLxYVeVp7Rg5lkiVlGZSDnBr5hopAfX3hvxDp3jP4k6NpHhKG6u9KXQE0XUS8e0pBh0aR8EqoUlGznGRgGvB/it4ktfE3ja6uNMP+gWgWysgOgt7ceXHj/eA3fjXn8NzcW4YQSMgcbW2kjcPQ46ioaACiiimAUUUUAFFFFABX6JfsW6HcWvhvWfEEqkR3lxFCme/kKxJHtmTH4V8Y/Dj4ZeJ/idriaToEJ8oEefcsD5UKnqWPr6L1Nfr94O8KaV4I8NWnhfRl229pGEBPVj1Z292Ykn60gOmooopAFFFFABRRRQAUUUUAeReLfDfiPWprq2fT7K+SUYtbp28qW3yO+FLNtPIwfrVLUvA+vwX630O7UDNZxW02LmS2PmRLt3MU++rdSDzXtVFO4HjF94C1by7mCxjjVH0VbGNQ5IEocsQC3O3ngmvWtOgkttPgtpfvRxIrY9QoBq7RSAKKKKACiiigAooooAKrXR/dhfUj/GrNZ8j+bJkfdXgUANooooArW//ACEpf+uUf83rWFZNv/yEpf8ArlH/ADetYUAPpRSUooA//9L7sooooAKw/Ees/wDCP6RJqgiM5RkQRghSxkdUHJ4HLVuVynjawv8AUvDktrpkXnTeZC6x5C7vLlRyMsQBwD1oA84/srx9/a/2wQ332bbnyvt8f+s3Z67fu44xXq3hzWv+Eg0ePVDEYC7OhjJDFTG7IeRweVrzLyvHX9oeb/Z0v2T7R9o+z/6J97du+/5mc55zXfeCbC/03w5Fa6nF5M3mTO0eQ23zJXcDKkg8EdKbA6uvJNU8TeKRreswafdWNvBpSxMFuY2JffFvOXDrjnjoa9brybWfhja+INR1u+1JIS98sP2SbGZIWjjC5ORwNwHAJyOtCAtweP4Vjj1a/LxwnS4r6S3WPcyCR8F9+4ZA9NvQZz2rqrzxVpNjetYyF3dLU3jGNS4Eedo+7kksegA5waw7Twxqd1q/9pa/5DLNpa2M6RFiC+8lyAVHyEHjv7Vz+l+AvElj4c1G0e9QajcpFBDOjMNsEACxqWwGUsN24joWyKANPWviCkXh7U7zTYZbe+sIFm8m7jKHa5wrYzypwe/XrW5418Qz+GtBXV4dvE8CPuBYBJJFVsAc5wTivO3+G2uXFvq21LW1OoWKWyIsssuHVyxZ5HXccg9ce2OMn0XxroOoeIdBGm6Y8ccyzQyhpclR5UiueAMnp07+ooAZb+PNClivJLzzbNrFBLMlzGY3EbfdYA9QSMDHOeOtZ118RLFNKv7q3tblbqztzci2njMbunQOAeqA/eI5HcVj6h4H1/xNJqF9r8lvbzz20dtbrblnVfKk84M5YKTlwOAOBVt/CniPXrq71DxE1tBLJp8thCluWdf3vLSMWVT1AwuOB3oA0ofiBZfYLKae1ujc3cBuPs8URZ1RcBnIz93J47n0ruLW5ivLaO7hzslUOu4FTgjIyDgg+xrybUfB/iXUNK0+3uLawkntIDBvE00TowwFkjmRd2CBkoVHPc16Zolneafo9tY6hObmeKJUkmPV2AwW/GgDUooopAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAMk+4fpWp2rLk+4fpWp2oASmGn0w0AU5f8AWj6H+lJSy/60fQ/0pKACiiigAooooA5W28V289nPftA6RQKTncjM2CQAFDEgkjjOK19N1Maj5yNE8MkDhHR8EglQwIKkgggiuWfwlcTvOWNvAGheKPyIyuS7hwzjPYr0B7k55rU0/SNR060u2tTBHcXDBkUKxiTaqqBjIJ6ZPTrTAuatrg0lsvbzSRqoeSRANqKTjqxGT3wuTj8Mxr4hgbURYeVJsMxgE3y7PMCbyuM7ug64xnioda03VdQu7doGha3i+dopNw3SA5UnGcheoHryegqqvhqZdaF+Wj8oXBuM7T5mShXZnptyS2fwx3oA7Ciiq0UUTRglQSfakBZoqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqtDDCYx8o/KpPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKjhhhMY+UflQBZoqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqtDDCYx8o/KpPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKjhhhMY+UflQBZoqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqtDDCYx8o/KpPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKjhhhMY+UflQBZoqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqtDDCYx8o/KpPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKjhhhMY+UflQBZoqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqtDDCYx8o/KpPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKjhhhMY+UflQBZoqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqLyIf7i/kKPIh/uL+QoAloqtDDCYx8o/KpPIh/uL+QoAlopAABgUtABRRRQA6D7v4n+dWarQfd/E/zqzQBG/3T9Ky9N/5B8H/XNf5CtR/un6Vl6b/yD4P+ua/yFAF2iiigBOQdynBFcx4p8F+DfHFsLXxfpsN4FGFdl+df911w6/ga6iigD52l/ZX+C8shdbe5jB/hWd8D88n9aj/4ZT+DP/PO7/7/ALf4V9G0UAfOX/DKfwZ/553f/f8Ab/Cj/hlP4M/887v/AL/t/hX0bRQB85f8Mp/Bn/nnd/8Af9v8KP8AhlP4M/8APO7/AO/7f4V9G0UAfOX/AAyn8Gf+ed3/AN/2/wAKP+GU/gz/AM87v/v+3+FfRtFAHzl/wyn8Gf8Annd/9/2/wo/4ZT+DP/PO7/7/ALf4V9G0UAfOX/DKfwZ/553f/f8Ab/Cj/hlP4M/887v/AL/t/hX0bRQB85f8Mp/Bn/nnd/8Af9v8KP8AhlP4M/8APO7/AO/7f4V9G0UAfOX/AAyn8Gf+ed3/AN/2/wAKv6f+zD8FbCcTvZS3OOQs08hX8lK5/GvfqKAK+j6boPh+xTTNDt4bS3j+7HCgRR+AA5961PtEP96qdFAFz7RD/eo+0Q/3qp0UAXPtEP8Aeo+0Q/3qp0UAXPtEP96j7RD/AHqp0UAXPtEP96j7RD/eqnRQBc+0Q/3qPtEP96qdFAFz7RD/AHqPtEP96qdFAFz7RD/eo+0Q/wB6qdFAFz7RD/eo+0Q/3qp0UAXPtEP96mm6iHTJ+gqrRQA6SV5eD8q+nc02iigAooooArW//ISl/wCuUf8AN61hWTb/APISl/65R/zetYUAPpRSUooA/9P7sooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigBkn3D9K1O1Zcn3D9K1O1ACUw0+mGgCnL/rR9D/SkpZf9aPof6UlABRRRQAUUUUAFFFFABRRRQAVFD/qhUtRQ/wCqFAEtVri8trV4o7hwrTPsQH+JsE4H4CrNZWn6lBqrzGFDst5TEHOMMyj5iv0JIzQBq0UUUAFFFFAEUP8AqhUtRQ/6oVLQAUUUUAFFFFABUUP+qFS1FD/qhQBLRRRQAUUUUAFFFFAEUP8AqhUtRQ/6oVLQAUUUUAFFFFABUUP+qFS1FD/qhQBLRRRQAUUUUAFFFFAEUP8AqhUtRQ/6oVLQAUUUUAFFFFABUUP+qFS1FD/qhQBLRRRQAUUUUAFFFFAEUP8AqhUtRQ/6oVLQAUUUUAFFFFABUUP+qFS1FD/qhQBLRRRQAUUUUAFFFFAEUP8AqhUtRQ/6oVLQAUUUUAFFFFABUUP+qFS1FD/qhQBLRRRQAUUUUAFFFFAEUP8AqhUtRQ/6oVLQAUUUUAFFFFADoPu/if51ZqtB938T/OrNAEb/AHT9Ky9N/wCQfB/1zX+QrUf7p+lZem/8g+D/AK5r/IUAXaKKw/Eev2XhjRptbvwzRw4+VBlmLMFUDOBySBzQBuUV5zc+P59N0u9v9a0q5tHsolm2MUZZEZto2yISuQeoJyK6228Q6DeRTz2t7BIlt/rmWRSI8f3yDx+NAGzRWHD4n8OXNkdRt763e3VxGZVkUqGJwFJzjJJ4FRyeK/DEUcEsuoWyrc58ljKgD4ODtOeeeOKAOgorIu/EGhafeR6ffXkEM8uNkbyKrNngYBOTk9K16ACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAK1v/yEpf8ArlH/ADetYVk2/wDyEpf+uUf83rWFAD6UUlKKAP/U+7KKKKACiiue8TeI7Xwvpw1C6ilmDSLEqRAFizZx94gdvWgDoaK8z/4TfxF/Yf8AwkX9iH7L5H2nd9pjz5e3fnGM5x2rq/DPiO18UacdRtYpIdrtGySgBgy4yOCR39aAOhoorB1zxNovhxrZdXm8o3Uoii4Jyx9cA4HPJPAoA3qKx77XdN028jsLtysskUsygAnKQgFzkemR9auaff22qWEGp2TbobiNZY2IIyrjIODyODQBcorGn17T4YbmWItO1o4SWOFTI6s2CBtAyeGB+lbGRQAtFFFABRVOHULK4vJrCGRWmtwplQdVDglc/XBq5QAUUVzmt+LNB8PXEFpqs+yW5YLGgBZjuIUEhQcLk4yeM0AdHRXIal468NaVqDabeTMHiKiV1jdo4i/3RJIAVTPua6/ryKACiiigAooooAKKKKACiiigAooooAZJ9w/StTtWXJ9w/StTtQAlMNPphoApy/60fQ/0pKWX/Wj6H+lJQAUUUUAFFFFABRRRQAUUUUAFRQ/6oVLUUP8AqhQBR1PVIdMWHzFZ3nlWJEXGSW+vYDJPsK0URIxtQBR1wOOtZWnala6w00kMZK20zRLIwGGZRhivsCSM1r0AFFFFABRRRQBFD/qhUtRQ/wCqFS0AFFFFABRRRQAVFD/qhUtRQ/6oUAS0UUUAFFFFABRRRQBFD/qhUtRQ/wCqFS0AFFFFABRRRQAVFD/qhUtRQ/6oUAS0UUUAFFFFABRRRQBFD/qhUtRQ/wCqFS0AFFFFABRRRQAVFD/qhUtRQ/6oUAS0UUUAFFFFABRRRQBFD/qhUtRQ/wCqFS0AFFFFABRRRQAVFD/qhUtRQ/6oUAS0UUUAFFFFABRRRQBFD/qhUtRQ/wCqFS0AFFFFABRRRQAVFD/qhUtRQ/6oUAS0UUUAFFFFABRRRQBFD/qhUtRQ/wCqFS0AFFFFABRRRQA6D7v4n+dWarQfd/E/zqzQBG/3T9Ky9N/5B8H/AFzX+QrUf7p+lZem/wDIPg/65r/IUAXa5zxZa3t7oM9rYWsF67gZt7jhJFyNy57HH3SeAcV0dFAHzvceD/Fd1omsafpllNZWdzapHBYz3CzHzg4LMhLMEXbxjdzXQeIvCeuxarqN34as4fLn02CBFYRlGkSYlhsb5Swj+6WG3OK9oop3A+cj4H8UXsOrefaSsl7Pp7otw8Bdlhc+buEeEGB2HUeprZ8XeCtXm8QXl3ZW01zaX1qlusds9vGE27sq/nK2EbOcpyD2PFe6UUXA8F17wj4kh1BX8PWjtK0FtCZZJIZoJPJ4PnxyqGBXs0fXrgGveRnAzS0UgCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAK1v/wAhKX/rlH/N61hWTb/8hKX/AK5R/wA3rWFAD6UUlKKAP//V+7KKKKACszWNG03X9PfS9WiE0MmMqcjkHIIIwQQehFadFAHj66R4o+xf8K4e5tDbfZ9nn/P9o+y52Y8vbs3Y+Xdu98V6bo+jaboGnppekxCGCPOFGTyTkkk5JJPUmuc/4QTS/wC0/wC1/tV95/TP2mT7u7ds6/dz26V21MArwbxVZ6x4z8TalaaXax3VvZWhsQ0k3lBJ5gJGdfkbJUBR2xXvNGBSA+f01mXXpNIv7kEXA0rUYpweoljEaOD/AMCBNdr4Wi8Ut4W0Q6RNaJbCwtt6zRuzk7BnBV1A4xjIPNelYHpS07gfNOr22l6Uni2G2/c3vnwui7mDmFjCSwGeVLk8/hVrxFZCWPxLrQkmS5sr+3+zukjr5eVhDbQDjkEg8V9F7VznHNGBRcD58123v9AfxDpXhcypGLezmKh3cqHdlndSSzAlBzjnjI5rovhuIv7XvDpd3by2fkx5htmmljWTJ+YPJwGK/eUHPAJFew4FIqqgwoAHtRcDwDWLYaZ4m8TyaKpj1SWziltACd75VvNaME8ke3Q1Wjn0dJJx4FnkltDpNy18d7uqyBR5RYsTiUndkcHHWvonAznHNU76wt7+wn06XKpcRtG5Xg4cYOPfmi4HgnhC40xtW8PHw5PNLeSQH+1FZ3b5PJ6yhiQpEmNnT24r0L4mQxf2FFOFG83tmpbHOBOpAz6c13OnWEGmWMNhb5KQRrEpPUhBgZPrgVdxnrRcD591HUrHSdK8U+GdTz/aF/cTtbQ4JacXCKsRT+9g8HHTHNe56VBNa6XbW1ycyRxIrn/aCgH9avFVJ3EDIpaQBRRRQAUUUUAFFFFABRRRQAUUUUAMk+4fpWp2rLk+4fpWp2oASmGn0w0AU5f9aPof6UlLL/rR9D/SkoAKKKKACiiigAorlbbxXbz2c9+0DpFApOdyMzYJAAUMSCSOM4rX03UxqPnI0TwyQOEdHwSCVDAgqSCCCKANOiuf1TxBBpczRPFJIIoxNKybcRxkkbjkgnoTgZ4BoXxDA2oix8qTYZTAJvl2eYE3lcZ3dB1xjPFAHQVjX2qxaVFbrKjO9xKsSIvUljyeewGSa8b+JfxC8SQeKIPh94IZIryUL5szYyGcbgilsgfLyT78YrgtD+JfjbwnrdjD40nj1HT7w7klDJJtUsULxyJ3U5BB9xWTqJOxzyxEU7H1ukaRrtjUKMk4AxyeTT6VhtOKStToCiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/VCpaih/wBUKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/VCpaih/wBUKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/VCpaih/wBUKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/VCpaih/wBUKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/VCpaih/wBUKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigB0H3fxP86s1Wg+7+J/nVmgCN/un6Vl6b/yD4P8Armv8hWo/3T9Ky9N/5B8H/XNf5CgC7QSAMmiopF8xkhPR2wfoBk/yoAdGs843RAKvZm7/AEFSfZbn/nov/fJ/+KrR6cCigDP+y3P/AD0X/vk//FUhtroDIdG9sEfrk1o0UAZKuSxjcbWHUGpCQBk1JfKAqTDqrAfgxxVaRfMZIT0dsH6AZP8AKgB0azzjdEAq9mbv9BUn2W5/56L/AN8n/wCKrR6cCigDP+y3P/PRf++T/wDFUfZbn/nov/fJ/wDiq0KKAM/7Lc/89F/75P8A8VR9luf+ei/98n/4qtCigDP+y3P/AD0X/vk//FUfZbn/AJ6L/wB8n/4qtCigDP8Astz/AM9F/wC+T/8AFUfZbn/nov8A3yf/AIqtCigDP+y3P/PRf++T/wDFUfZbn/nov/fJ/wDiq0KKAM/7Lc/89F/75P8A8VR9luf+ei/98n/4qtCigDP+y3P/AD0X/vk//FUfZbn/AJ6L/wB8n/4qtCigDP8Astz/AM9F/wC+T/8AFUfZbn/nov8A3yf/AIqtCigDP+y3P/PRf++T/wDFUfZbn/nov/fJ/wDiq0KKAM/7Lc/89F/75P8A8VR9luf+ei/98n/4qtCigDP+y3P/AD0X/vk//FUfZbn/AJ6L/wB8n/4qtCigDP8Astz/AM9F/wC+T/8AFUfZbn/nov8A3yf/AIqtCigDONtdAZDo3tgj9cmolcljG42sOoNa1Ub5QFSYdVYD8GOKAIyQBk0yNZ5xuiAVezN3+gpsi+YyQno7YP0Ayf5Vr9OBQBnfZbn/AJ6L/wB8n/4ql+y3P/PRf++T/wDFVoUUAZxtroDIdG9sEfrk1ErksY3G1h1BrWqjfKAqTDqrAfgxxQBHRRRQBWt/+QlL/wBco/5vWsKybf8A5CUv/XKP+b1rCgB9KKSlFAH/1vuyiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAGSfcP0rU7VlyfcP0rU7UAJTDT6YaAKcv+tH0P9KSll/1o+h/pSUAFFFFABRRRQBwb+Erid5yxt4A0LxR+RGVyXcOGcZ7FegPcnPNamn6RqOnWl21qYI7i4YMihWMSbVVQMZBPTJ6da6iigDj9e8Nz6tctLG0YE0IgcupJQDcNyY77XYc+tCeGpl1kX26PyhcG4ztPmZKFdmem3JLZ/DHeuwooA+c/iJ4U1fR/iFa/EzS7WW+twUa4igGZFZF2Zx6FQOe2DmuCg8L6x8TdZ02COwurezslKXF5dgKzoXL7cKqqSAcKACeea+ygSORXz/8ADXxPr9z8VfGHhTXLqWeO1kgntEkORHG4JIUdh8y1i4JuxzSw6bvfQ99kjidyxUH6imeRD/cX8hUtFbHSReRD/cX8hR5EP9xfyFS0UAReRD/cX8hR5EP9xfyFS0UAVYYIfKHyL+VS+RD/AHF/IUQ/6oVLQBF5EP8AcX8hR5EP9xfyFS0UAReRD/cX8hR5EP8AcX8hUtFAEXkQ/wBxfyFRQwQ+UPkX8qtVFD/qhQAeRD/cX8hR5EP9xfyFS0UAReRD/cX8hR5EP9xfyFS0UAReRD/cX8hR5EP9xfyFS0UAVYYIfKHyL+VS+RD/AHF/IUQ/6oVLQBF5EP8AcX8hR5EP9xfyFS0UAReRD/cX8hR5EP8AcX8hUtFAEXkQ/wBxfyFRQwQ+UPkX8qtVFD/qhQAeRD/cX8hR5EP9xfyFS0UAReRD/cX8hR5EP9xfyFS0UAReRD/cX8hR5EP9xfyFS0UAVYYIfKHyL+VS+RD/AHF/IUQ/6oVLQBF5EP8AcX8hR5EP9xfyFS0UAReRD/cX8hR5EP8AcX8hUtFAEXkQ/wBxfyFRQwQ+UPkX8qtVFD/qhQAeRD/cX8hR5EP9xfyFS0UAReRD/cX8hR5EP9xfyFS0UAReRD/cX8hR5EP9xfyFS0UAVYYIfKHyL+VS+RD/AHF/IUQ/6oVLQBF5EP8AcX8hR5EP9xfyFS0UAReRD/cX8hR5EP8AcX8hUtFAEXkQ/wBxfyFRQwQ+UPkX8qtVFD/qhQAeRD/cX8hR5EP9xfyFS0UAReRD/cX8hR5EP9xfyFS0UAReRD/cX8hR5EP9xfyFS0UAVYYIfKHyL+VS+RD/AHF/IUQ/6oVLQBF5EP8AcX8hR5EP9xfyFS0UAReRD/cX8hR5EP8AcX8hUtFAEXkQ/wBxfyFRQwQ+UPkX8qtVFD/qhQAeRD/cX8hR5EP9xfyFS0UAReRD/cX8hR5EP9xfyFS0UAReRD/cX8hR5EP9xfyFS0UAVYYIfKHyL+VS+RD/AHF/IUQ/6oVLQAgAAwKWiigAooooAdB938T/ADqzVaD7v4n+dWaAI3+6fpWXpv8AyD4P+ua/yFaj/dP0rL03/kHwf9c1/kKALtM/5eIf94/+gmn0z/l4h/3j/wCgmgDVoorG1/QdP8S6Y+k6mHMLkE+W5Rsqcj5lINAGxkUteb6R8KvCWialDqtiLjzoG3JvnkZc4xyCSDXpFAFO+/49/wDgSf8AoQqt/wAvEP8AvH/0E1Zvv+Pf/gSf+hCq3/LxD/vH/wBBNAGrRRRQAUUUUAFFFFABRRRQAUUUUAFFFFAHAfEWDx5e6PDpvw/lhtbm5nEc91MN3kQbWLSIvd8gADB69uo8c+EnjfxKnwP1nxXrN0+oXumtfMkk5yW8hNyg+2RXuHjfXvEnh7So7vwxo761O8oRoElWEqhViX3OCDggDHvXzd8KPDPxFh8D6x8MPEWhSadFqUV6630k0bKr3C7VQouT3znPbpQBw+g+OvEujS+G/FA8Vzare6pe2sGqaXKVMUUd6CybFH3CFHbvjoOD9918M6J8P/Husnw34Rv/AAxHpR0W8tri/wBV3xn7QlmCsYBUbmJU4GScewr7moAKKKKACiiigAooooAKKKKACiiigAqnff8AHv8A8CT/ANCFXKp33/Hv/wACT/0IUAVv+XiH/eP/AKCa1ayv+XiH/eP/AKCa1aACuc8PeJrLxI18tmjp9gu5LOTfjl48ZK4J454zg+1Wte0HT/EmnNpWphzCxDHy3ZGypyPmUg15T4B+FFnoOp3mqajHKkseoSyWeJ2YGDA2FwGwT1zu59aYHt9U77/j3/4En/oQq5VO+/49/wDgSf8AoQpAQ0UUUAVrf/kJS/8AXKP+b1rCsm3/AOQlL/1yj/m9awoAfSikpRQB/9f7sooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigBkn3D9K1O1Zcn3D9K1O1ACUw0+mGgCnL/rR9D/SkpZf9aPof6UlABRRRQAUUUUAFFFFABRRRQAV8w2pbRP2oMdE1nRz+LxN/MCP8jX09Xy78Uf8AiT/F3wN4lU7Q91NYuf8ArsAqj8d5rnqStUgu9/yA+oqKKK6ACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/VCpaih/wBUKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/VCpaih/wBUKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/VCpaih/wBUKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/VCpaih/wBUKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/VCpaih/wBUKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigB0H3fxP86s1Wg+7+J/nVmgCN/un6Vl6b/yD4P8Armv8hWo/3T9Ky9N/5B8H/XNf5CgC7UUjeWyTHojZP0Iwf51LQQCMGgDS68iisqNp4BtiIZeyt2+hqT7Vc/8APNf++j/8TQBo0Vn/AGq5/wCea/8AfR/+JpDc3RGAiL75J/TAoAffMCqQjqzA/gpzVaRvLZJj0Rsn6EYP86VUIYyOdzHqTUhAIwaANLryKKyo2ngG2Ihl7K3b6GpPtVz/AM81/wC+j/8AE0AaNFZ/2q5/55r/AN9H/wCJo+1XP/PNf++j/wDE0AaFFZ/2q5/55r/30f8A4mj7Vc/881/76P8A8TQBoUVn/arn/nmv/fR/+Jo+1XP/ADzX/vo//E0AaFFZ/wBquf8Anmv/AH0f/iaPtVz/AM81/wC+j/8AE0AaFFZ/2q5/55r/AN9H/wCJo+1XP/PNf++j/wDE0AaFFZ/2q5/55r/30f8A4mj7Vc/881/76P8A8TQBoUVn/arn/nmv/fR/+Jo+1XP/ADzX/vo//E0AaFFZ/wBquf8Anmv/AH0f/iaPtVz/AM81/wC+j/8AE0AaFFZ/2q5/55r/AN9H/wCJo+1XP/PNf++j/wDE0AaFFZ/2q5/55r/30f8A4mj7Vc/881/76P8A8TQBoUVn/arn/nmv/fR/+Jo+1XP/ADzX/vo//E0AaFFZ/wBquf8Anmv/AH0f/iaPtVz/AM81/wC+j/8AE0AaFUb5gVSEdWYH8FOaYbm6IwERffJP6YFRKhDGRzuY9SaAEkby2SY9EbJ+hGD/ADrX68is0gEYNMjaeAbYiGXsrdvoaANWis77Vc/881/76P8A8TS/arn/AJ5r/wB9H/4mgDQqjfMCqQjqzA/gpzTDc3RGAiL75J/TAqJUIYyOdzHqTQBJRRRQBWt/+QlL/wBco/5vWsKybf8A5CUv/XKP+b1rCgB9KKSlFAH/0PuyiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAGSfcP0rU7VlyfcP0rU7UAJTDT6YaAKcv+tH0P9KSll/1o+h/pSUAFFFFABRRRQAUUUUAFFFFABXy9+0rGbbwbp/iSP7+lapb3AI64yQf1Ir6hrxD45aZ/a3wl1u2xkpbmcf8AbFhJ/wCy1w4p2lTfmNHtcMqTxLNGcq6hgR3B5FSVw3wy1X+2/h5omqE5MtjAW/3ggDfqDXc13CCiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/AFQqWoof9UKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/AFQqWoof9UKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/AFQqWoof9UKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/AFQqWoof9UKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigAqKH/AFQqWoof9UKAJaKKKACiiigAooooAih/1QqWoof9UKloAKKKKACiiigB0H3fxP8AOrNVoPu/if51ZoAjf7p+lZem/wDIPg/65r/IVqP90/SsvTf+QfB/1zX+QoAu0UVHLJ5aFhyegHuaACSVI+G6noByaj85+0bfp/jT4ohGMnlj1NRy3tnBPHazSoksufLRmAZsddoPJx7UAO86T/nk3/jv+NOSZHO3kN6Hg1Wh1PTbm6ext7iKSaL78aupdfqoOR+NWpI1kXDfge4oAkoqGF2YFX+8pwf8aZJmWTyRwAMt/QUAONwmcRguf9n/AB6UedJ/zyb/AMd/xqZVCjaowBVGDVNMuZZILe4ikeH/AFiq6kp/vAHj8aALHnSf88m/8d/xo86T/nk3/jv+NUrTXNF1BmSxu4Jii7mEcisQB3ODwKni1LTp7YXsE8bwsQokVwVJJ2gAg4znj60AS/aFX/WKye56fmM1YBBGRR1qsB5EgQfcboPQ/wD16ALNRySpHw3U9AOTRLJ5aFhyegHuaSKIRjJ5Y9TQAzzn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iiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigBkn3D9K1O1Zcn3D9K1O1ACUw0+mGgCnL/rR9D/SkpZf9aPof6UlABRRRQAUUUUAFFFFABRRRQAVnPJ5Ns0voCa0ayrlC9g6jrg/oayqK6GYFjbG9uS0vIHLe9eWfEqHwfoHxG8NeM9d1u20l7BZl8iRWZ5o5Bt42/dUZbLHivXdFkVZXjPVhx+FfOvx3/Z98Q/E7xTb+J/Dl5bxnyEt5orlmULsJIZCqtkHPI45+vE01qB9O3NvaajZre2bLIsiCSORCCrqRkEEcEEdDVHRp2WUwHowyPqKh8I+H4/BPg2w8NGYzjT7dYjKeNxA5IHYZ6DsKTSVL3oYdgSa6BHWUUUUgIof9UKlqKH/VCpaACiiigAooooAKih/1QqWoof8AVCgCWiiigAooooAKKKKAIof9UKlqKH/VCpaACiiigAooooAKih/1QqWoof8AVCgCWiiigAooooAKKKKAIof9UKlqKH/VCpaACiiigAooooAKih/1QqWoof8AVCgCWiiigAooooAKKKKAIof9UKlqKH/VCpaACiiigAooooAKih/1QqWoof8AVCgCWiiigAooooAKKKKAIof9UKlqKH/VCpaACiiigAooooAKih/1QqWoof8AVCgCWiiigAooooAKKKKAIof9UKlqKH/VCpaACiiigAooooAdB938T/OrNVoPu/if51ZoAjf7p+lZem/8g+D/AK5r/IVqP90/SsvTf+QfB/1zX+QoAu05P9cn1P8AI02nJ/rk+p/kaANCuJ+IJ1aHwre32k3bWbWtvLOWRQXYohZVBOQoyOeM44GK7as7WNMg1rSrnR7ossV1E8LlMBgrqVOMgjOD6UAebX91rWpy6xd219La/wBkQx+QibdrSeSJmaUEHcDuC44AAPfmu+TUrm48OLq9ssayyW4mUSttQEruwzdh6msjVPBNjqU8soubi3S5jWG6jhZQs6IMAPlSQcHBKlSRx6V1MtlZz2hsJ4keArsMbAFSvTBB4xTA5Pwd4ubxek95DB5EEWxArsDLvK7mJUcBCCNhz8w56YrC+Imv6pDaT6f4fmMElrGLm5mXBKLnCRjP8Uh5PooPqK9LS0tY7hruONFldQjOAAxVc7QT1wMnA965jxB4E8K+JUmOp2UJmnAVrgRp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hQBdpyf65Pqf5Gm05P8AXJ9T/I0AaFMZN3cj6U+igCLyv9pvzo8r/ab86looAi8r/ab86PK/2m/OpaKAIvK/2m/Ojyv9pvzqWigCLyv9pvzo8r/ab86looAi8r/ab86PK/2m/OpaKAIvK/2m/Ojyv9pvzqWigCLyv9pvzo8r/ab86looAi8r/ab86PK/2m/OpaKAIvK/2m/Ojyv9pvzqWigCLyv9pvzo8r/ab86looAi8r/ab86PK/2m/OpaKAIvK/2m/Ojyv9pvzqWigCLyv9pvzo8r/ab86looAi8r/ab86PK/2m/OpaKAIvK/2m/Ojyv9pvzqWsux1zRdUlaDTbuC4dBllikVyvbkKTigC/5X+0350eV/tN+dZNx4m8OWmoLpF1f20d22NsDyoJDnphCc8/SpdQ17Q9JkWLVLy3tnYblWaRUJHqAxHFAGj5X+0350eV/tN+dUtP1nSNX3/wBlXUN15eN/kyK+3PTO0nGcU7UtX0rRrf7XrFzDaxZxvmdY1z6ZYgUAW/K/2m/Ojyv9pvzrPh17RLjTjq9veQPaDrOsimMfVwdv61Ug8WeFrmZLe21K0kkchVRZoyzE8AAA5JNAHQVBc/6k/UfzqeoLn/Un6j+dAFSiiigCtb/8hKX/AK5R/wA3rWFZNv8A8hKX/rlH/N61hQA+lFJSigD/0vuyiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAGSfcP0rU7VlyfcP0rU7UAJTDT6YaAKcv+tH0P9KSll/1o+h/pSUAFFFFABRRRQAUUUUAFFFFAARng0iqqKEQAAcADoKWigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAHQfd/E/zqzVaD7v4n+dWaAI3+6fpWXpv/IPg/wCua/yFaj/dP0rL03/kHwf9c1/kKALtOT/XJ9T/ACNNpyf65Pqf5GgDQrz34k6x4l8N6AviXw6izrYSrNeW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8LP2XNA8H3MeueL5V1S+jIaOMDFvGw74PLkdiQB7Z5r6toAKKKKQFa3/AOQlL/1yj/m9awrJtudSmPpHGP1Y1rigB1OptOoA/9D7sooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigBkn3D9K1aypPuH6Vq0ANppp5ppoAp3AwA47UyrbKCMGqBBhOD93saAJKKOvSigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACmudq5pWYKMmiNDI29uAOgoAsRJsQCpqAOKWgBhGaxrT9zJJZt1Riy+6scj8jkVt4rNvbV5Cs8BAlTpnoR3B9jQBLRVWC6jmJjPySD7yHqP8R71aoAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigApCQBk9BQzKoLMcAdzWfltSPlx8QfxN/f8AYe3qe9AFnTAZFe7Ix5zZH+6OB+nP41rCmIoUADtUgoAWnUgpaAP/0fuyiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAGSfcP0rVrKk+4fpWrQAhpKdTaAGkVEygjBqY00igCi0GDlDioysw71fIphWgCifO9RTSZ/UVcK00rQBT3z+1JvuPareym7KAK3mT+1HmXHtVnZSbKAK/mXHtR5lx7VY2UbKAK/mXHtR5lx7VY2UbKAK/mXHtR5lx7VY2UbKAK/mXHtR5lx7VY2UbKAK/mXHtR5lx7VY2UbKAK/mXHtR5lx7VY2UbKAK/mXHtR5lx7VY2UbKAK/mXHtR5lx7VY2UbKAK/mXHtR5lx7VY2UbKAK/mXHtR5lx7VY2UbKAK/mXHtR5lx7VY2UbKAK/mXHtR5lx7VY2UbKAK/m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cltE1yowJSg3j6NjNPl03T5vNE0EbefjzcqDv29N3HOO2au0UAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAsP+uP0H9auiqUX+tP0H9auCgB9OptOoA//X+7Ka4ypAp1FACKdyg0tRf6s57H9Kl60ANdFcbWGapPaMDmM1fooAzfKuunP509LRicyGr9FADURUG1RinUUUAFFFFABRRRQAUUUUAFIQDyRS0UAFFFFAB70UUUAFFFFABRRRQAUUUhIAyaAGyHC8dTxTgMDFMGXO89O1SUAMk+4fpWp2rLk+4fpWp2oASmGn0w0AU5f9aPof6UlLL/rR9D/SkoAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAH2/3PxP86sVWg+5+J/nVmgBjdKqR/wCrX6Vafoaqx/6tfpQA+iipIl3PzQA5YWbk8U/7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooArfZ/ej7P71ZooAqm3PY1CylTg1oVFMu5CfSgClRRRQAsX+tP0H9auCqcX+tP0H9auCgB9OptKKAP//Q+7KKKKACo9hH3Dj+VSUUAMzJ6CjMnoPzp9FADMyeg/OjMnoPzp9FADMyeg/OjMnoPzp9FADMyeg/OjMnoPzp9FADMyeg/OjMnoPzp9FADMyeg/OjMnoPzp9FADMyeg/OjMnoPzp9FADMyeg/OjMnoPzp9FADMyeg/OjMnoPzp9FADMyeg/OjMnoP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)";
    const heroMotion = ref({});
    function moveHero(event) {
      if (reducedMotion() || event.pointerType !== "mouse") return;
      const box = event.currentTarget.getBoundingClientRect();
      const x = (event.clientX - box.left) / box.width - 0.5;
      const y = (event.clientY - box.top) / box.height - 0.5;
      heroMotion.value = { "--hero-x": `${x * 12}px`, "--hero-y": `${y * 8}px`, "--hero-rotate": `${x * 2}deg` };
    }
    function resetHero() { heroMotion.value = {}; }
    const activeSection = ref("dashboard");
    const navGame = [
      { id: "dashboard", label: "Dashboard", icon: "M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3z" },
      { id: "market", label: "Market", icon: "M3 3v18h18M7 15l4-4 3 3 6-6" },
      { id: "trade", label: "Trade", icon: "M7 10h14l-4-4M17 14H3l4 4" },
      { id: "race", label: "The race", icon: "M4 22V4M4 4h13l-2 4 2 4H4" },
    ];
    const navPortfolio = computed(() => [
      { id: "holdings", label: "Holdings", icon: ICONS.wallet },
      { id: "trades", label: "Your trades", icon: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
        badge: s.value && s.value.trades.length ? String(s.value.trades.length) : "" },
      { id: "bots", label: "Rival bots", icon: "M12 8V4M8 4h8M5 8h14v11H5zM9 13h.01M15 13h.01M9 16h6" },
      { id: "top10", label: "All-time top 10", icon: ICONS.trophy },
    ]);
    let spy = null;
    let enteredWhileLoading = false;
    function watchSections() {
      if (spy || !("IntersectionObserver" in window)) return;
      spy = new IntersectionObserver((entries) => {
        entries.forEach((e) => { if (e.isIntersecting) activeSection.value = e.target.id; });
      }, { rootMargin: "-25% 0px -65% 0px" });
      ["dashboard", "market", "trade", "race", "trades", "holdings", "bots", "top10"]
        .forEach((id) => { const el = document.getElementById(id); if (el) spy.observe(el); });
    }

    const landingMode = computed(() => {
      if (!s.value) return store.offline ? "offline" : "loading";
      if (s.value.gameOver) return "finished";
      return s.value.day > 0 || s.value.trades.length > 0 ? "continue" : "new";
    });
    const playLabel = computed(() => ({ continue: "Continue game", finished: "Play again" })[landingMode.value] || "Play");
    const focusDash = () => nextTick(() => { const h = document.getElementById("dash-title"); if (h) h.focus({ preventScroll: true }); });
    function enterGame(then) {
      setView("game");
      window.scrollTo(0, 0);
      nextTick(() => { watchSections(); then(); });
    }
    const playMain = () => {
      const mode = landingMode.value;
      if (mode === "loading") enteredWhileLoading = true;
      enterGame(() => {
        if (mode === "continue" || mode === "offline" || mode === "loading") focusDash();
        else openStart();
      });
    };
    const playNew = () => enterGame(openStart);
    const playResults = () => enterGame(openResults);
    /* "Play seed 1 yourself": only opens the start dialog with the seed filled in. Nothing changes until Start trading. */
    const playSeed = () => enterGame(() => start.value.open({ seed: RACE_REPLAY.seed }));
    function goHome() {
      navOpen.value = false;
      setView("landing");
      if (spy) { spy.disconnect(); spy = null; }
      window.scrollTo(0, 0);
      nextTick(() => { const h = document.getElementById("landing-title"); if (h) h.focus({ preventScroll: true }); });
    }
    goHomeHook = goHome;

    const openStart = () => start.value.open();
    const openResults = () => results.value.open();

    /* Next day, then a one-line recap of what happened to you and the market. */
    async function nextDay() {
      if (!s.value || s.value.gameOver || store.busy) return;
      const youBefore = s.value.you.netWorth;
      const indexBefore = s.value.index;
      store.tradeMsg = null;
      const answer = await callServer("/api/next");
      if (!answer) return;
      store.recap = {
        day: s.value.day,
        youBp: changeBp(youBefore, s.value.you.netWorth),
        marketBp: changeBp(indexBefore, s.value.index),
        news: s.value.news,
        event: s.value.marketEvent,
      };
      if (s.value.gameOver) nextTick(openResults);
    }

    const reload = () => callServer("/api/state", "GET");

    /* Keyboard: N = next day, 1-5 = pick a stock (not while typing or in a dialog). */
    function onKey(event) {
      if (store.view !== "game" || event.target.closest("input, dialog") || event.metaKey || event.ctrlKey || event.altKey || !s.value) return;
      if (event.key === "n" || event.key === "N") nextDay();
      else if (event.key >= "1" && event.key <= String(s.value.stocks.length)) selectStock(Number(event.key) - 1);
    }

    onMounted(async () => {
      document.addEventListener("keydown", onKey);
      await reload();
      if (store.view !== "game") return;
      nextTick(watchSections);
      if (enteredWhileLoading) return;
      /* A fresh game nobody has touched yet: start with the welcome screen. */
      if (s.value && s.value.day === 0 && s.value.trades.length === 0) openStart();
      else if (s.value && s.value.gameOver) openResults();
    });
    onBeforeUnmount(() => { document.removeEventListener("keydown", onKey); if (spy) spy.disconnect(); });

    return { start, results, dayText, meterWidth, indexBp, ringPct, initials, greeting, tickerLoop,
             navOpen, activeSection, theme, toggleTheme, navGame, navPortfolio, openStart, openResults, nextDay, reload,
             landingMode, playLabel, playMain, playNew, playResults, playSeed, goHome, heroMotion, moveHero, resetHero, exampleGameShot,
             seedStocks, seedMango, bannerWorth, bannerLabel, bannerNote, bannerSpark };
  },
});

const app = createApp(App);
app.component("change-text", ChangeText);
app.component("count-up", CountUp);
app.component("stat-cards", StatCards);
app.component("allocation", Allocation);
app.component("day-recap", DayRecap);
app.component("sparkline", Sparkline);
app.component("standings", Standings);
app.component("stock-list", StockList);
app.component("price-chart", PriceChart);
app.component("race-chart", RaceChart);
app.component("race-plot", RacePlot);
app.component("live-race", LiveRace);
app.component("trade-panel", TradePanel);
app.component("account-panel", AccountPanel);
app.component("trades-list", TradesList);
app.component("bots-list", BotsList);
app.component("all-time", AllTime);
app.component("start-dialog", StartDialog);
app.component("results-dialog", ResultsDialog);
app.mount("#app");
