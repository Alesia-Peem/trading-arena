/*
 * Trading Arena - browser side, built with Vue 3 (no build step).
 *
 * This file has NO game rules. Every action is sent to the C server
 * (src/server.c), which answers with the whole game state as JSON.
 * Vue then redraws whatever changed.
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
  tradeMsg: null,    /* { ok, text } after a trade */
  recap: null,       /* what happened on the day you just finished */
  view: (() => { try { return sessionStorage.getItem("arena-view") === "game" ? "game" : "landing"; } catch (e) { return "landing"; } })(),
});
const setView = (v) => { store.view = v; try { if (v === "game") sessionStorage.setItem("arena-view", "game"); else sessionStorage.removeItem("arena-view"); } catch (e) { /* ignore */ } };

async function callServer(path, method = "POST") {
  if (store.busy) return null;
  store.busy = true;
  try {
    const response = await fetch(path, { method });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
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
      if (!s.value) return "Connecting to the C server...";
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
             landingMode, playLabel, playMain, playNew, playResults, playSeed, goHome,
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
