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
    const height = 280;
    const m = { top: 12, right: 12, bottom: 28, left: 64 };
    const hover = ref(null);

    const stock = computed(() => store.state.stocks[store.selected]);
    const history = computed(() => stock.value.history);
    const numDays = computed(() => store.state.numDays);
    /* The market index, scaled to start at this stock's day-0 price, so you can
       see whether the stock did better or worse than the whole market. */
    const marketLine = computed(() =>
      store.state.indexHistory.map((v) => (history.value[0] * v) / store.state.indexStart));
    const scale = computed(() => niceScale(
      Math.min(...history.value, ...marketLine.value), Math.max(...history.value, ...marketLine.value), 4));

    const plotW = computed(() => width.value - m.left - m.right);
    const plotH = height - m.top - m.bottom;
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
             marketPath, dayTicks, marks, sinceStartBp, reversedDays, label, onMove, tipStyle };
  },
});

const RaceChart = component("race-chart-tpl", {
  setup() {
    const wrap = ref(null);
    const width = useWidth(wrap, 640);
    const height = 240;
    /* Phones: thinner margins for the name labels, and day labels every 10 days. */
    const narrow = computed(() => width.value < 480);
    const m = computed(() => (narrow.value
      ? { top: 12, right: 84, bottom: 28, left: 64 }
      : { top: 12, right: 112, bottom: 28, left: 72 }));

    const race = computed(() => store.state.race);
    const scale = computed(() => {
      const all = race.value.flatMap((r) => r.worth);
      return niceScale(Math.min(...all), Math.max(...all), 4);
    });
    const plotW = computed(() => width.value - m.value.left - m.value.right);
    const plotH = computed(() => height - m.value.top - m.value.bottom);
    const x = (day) => m.value.left + (day / store.state.numDays) * plotW.value;
    const y = (v) => m.value.top + ((scale.value.max - v) / (scale.value.max - scale.value.min)) * plotH.value;
    const dayTicks = computed(() => (narrow.value ? [0, 10, 20, 30] : [0, 5, 10, 15, 20, 25, 30]));

    /* Bots first, you last, so your line is drawn on top. */
    const lines = computed(() => race.value
      .map((r, i) => ({ r, i }))
      .sort((a, b) => Number(a.r.isYou) - Number(b.r.isYou))
      .map(({ r, i }) => ({
        key: i,
        cls: r.isYou ? "is-you" : "bot-" + i,
        color: PLAYER_COLORS[i % PLAYER_COLORS.length],
        d: smoothPath(r.worth.map((v, day) => [x(day), y(v)])),
      })));

    /* A soft shaded area under your own line. */
    const youArea = computed(() => {
      const mine = race.value.find((r) => r.isYou);
      if (!mine || mine.worth.length < 2) return "";
      const pts = mine.worth.map((v, day) => [x(day), y(v)]);
      const bottom = m.value.top + plotH.value;
      return smoothPath(pts) + ` L${pts[pts.length - 1][0].toFixed(1)} ${bottom} L${pts[0][0].toFixed(1)} ${bottom} Z`;
    });

    /* Name each line at its end, nudged apart so labels never overlap. */
    const labels = computed(() => {
      const maxChars = narrow.value ? 9 : 12;
      const list = race.value.map((r, i) => {
        const last = r.worth.length - 1;
        return {
          key: i, isYou: r.isYou, x: x(last), y: y(r.worth[last]), color: PLAYER_COLORS[i % PLAYER_COLORS.length],
          text: r.name.length > maxChars ? r.name.slice(0, maxChars - 1) + "..." : r.name,
        };
      }).sort((a, b) => a.y - b.y);
      for (let i = 1; i < list.length; i++) list[i].y = Math.max(list[i].y, list[i - 1].y + 15);
      return list;
    });
    const label = computed(() =>
      `Net worth of all players from day 0 to day ${store.state.day}. Leading: ${store.state.leaderboard[0].name}.`);

    return { wrap, width, height, m, scale, x, y, dayTicks, lines, labels, label, youArea };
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
    /* You can go back to the current game once it has started (a day passed or a trade made). */
    const resumable = computed(() => !!store.state && (store.state.day > 0 || store.state.trades.length > 0));
    const seedError = computed(() => {
      if (seed.value === "") return "";
      return /^\d+$/.test(seed.value) && Number(seed.value) <= MAX_SEED
        ? "" : "Use a whole number, or leave it empty for a random game.";
    });

    const open = () => { if (!dlg.value.open) dlg.value.showModal(); };
    const close = () => dlg.value.close();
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
    return { dlg, name, seed, resumable, seedError, open, close, onCancel, start, backHome };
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
      return (gap >= 0
        ? "You beat the market by " + points + " points."
        : "The market beat you by " + points + " points. Most real traders don't beat it either.") +
        " You paid " + money(s.you.feesPaid) + " in fees.";
    });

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
    return { dlg, title, savedNote, lessonRows, verdict, open, close, replay, newGame };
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
             landingMode, playLabel, playMain, playNew, playResults, goHome };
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
app.component("trade-panel", TradePanel);
app.component("account-panel", AccountPanel);
app.component("trades-list", TradesList);
app.component("bots-list", BotsList);
app.component("all-time", AllTime);
app.component("start-dialog", StartDialog);
app.component("results-dialog", ResultsDialog);
app.mount("#app");
