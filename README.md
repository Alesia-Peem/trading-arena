# Stock Trading Arena

**Report and slides:** see [docs/](docs/README.md) for the full project report, presentation slides and speaking script. Live website: https://trading-arena-zeta.vercel.app/

A CPE101 project in C. You trade five made-up stocks for 30 days against three computer traders, and the game shows how risky trading is without you losing real money.

## How the market works

- **The whole market has a mood each day.** Every stock follows it by its *beta*: Golden Rice Farms moves half as much as the market, Lucky Coin Crypto twice as much.
- **Crashes and rallies.** About 1 day in 25 the whole market falls 4-8% or rises 3-6%.
- **Company news.** Some days one company jumps or drops 10-25% on a headline.
- **Trading fees.** Every buy and sell costs 0.15%, like a Thai online broker.
- **A market index** starts at 1,000.00, so you can check whether you beat the market.

At the end, the game ranks you against the bots, then shows what you would have had if you had kept your cash, followed the market index, or bought the best stock on day 0 and held it. Your result goes into an all-time top 10, saved in `scores.txt`.

## The website

The browser version shows everything above, plus:

- **The race:** a chart of everyone's net worth, day by day
- **Your trades:** every buy and sell with its price and fee, and B / S marks on the price chart
- **Profit/loss per holding:** the average price you paid and how much you're up or down
- **Your name and the all-time top 10:** finished games are saved to `scores.txt` by the C server
- **Performance explained:** largest observed peak-to-later-value fall (drawdown), total fees, and the difference from keeping your starting cash, calculated in C and also printed in the terminal.

The drawdown uses starting/daily net-worth snapshots plus the current value. It is not an intraday price record. Percentages truncate to 0.01%; the first pair wins ties at that precision. Fees are already included in net worth.

The trade list keeps the **latest 200 trades**. If older entries are removed, the page and terminal say how many are omitted. Those older trades no longer have chart marks, but balances, total fees and performance still include their effects. The C game functions reject buying and selling once day 30 is reached.

## Build and play

You need `gcc` and `make`. The game uses only the C standard library.

```bash
make            # build the terminal game
./arena         # play a random game
./arena 42      # the same game every time you use seed 42
make test       # run the unit tests
```

There is also a browser version, built from the same C game code. The page uses Vue 3 (`web/vue.global.prod.js`, saved in the repo), so it works offline and needs no build step. It can talk to the game in two ways:

```bash
make web        # the C web server (macOS or Linux), then open http://localhost:8080
make wasm       # compile the game to WebAssembly: writes web/arena.js (needs Emscripten)
```

When `web/arena.js` is there and the page is served by any static file server, the C game runs inside the browser tab instead of on a server. `./arena-server` does not serve `arena.js`, so there the page uses the server's API.

## Putting it online

**Vercel (the live website).** Vercel serves static files only, so it can't run `arena-server`. Instead it serves `web/`, and the page runs the C game compiled to WebAssembly (`web/arena.js`). Each visitor gets their own game. Their game and all-time top 10 are kept in their own browser (`localStorage`), so a reload carries on where they left off. `vercel.json` sets this up. After changing anything in `src/`, run `make wasm` again before deploying:

```bash
make wasm
npx vercel deploy --prod
```

**A Docker host.** The `Dockerfile` runs the web server on a host that supports Docker. It sets `ARENA_PUBLIC=1`; without that variable the server only accepts connections from your own computer.

This is a class demo, not a multi-user site: **every visitor shares one game**, and names saved to the top 10 are visible to everyone. On hosts with temporary disks, `scores.txt` is lost when the server restarts.

## Code layout

Each module is a `.h` file (what it offers) plus a `.c` file (how it works).

| Module | What it does |
|---|---|
| `rng` | Random numbers from a seed, so a game can be replayed |
| `market` | Prices, market mood, crashes and rallies, news, the market index |
| `portfolio` | Cash, shares, buying and selling, fees, net worth |
| `bots` | The three computer traders and their strategies |
| `game` | One whole game: the market, you and the bots, day by day |
| `display` | Money formatting, tables, charts, the leaderboard, the end-of-game lesson |
| `input` | Safe keyboard input: numbers and names |
| `scores` | The all-time top 10, read from and written to `scores.txt` |
| `api` | The one game and the top 10 as JSON, for the web page |
| `main.c` | The terminal game |
| `server.c` + `web/` | The browser version: `server.c` answers HTTP with `api.c`, or `web/arena.js` runs `api.c` in the browser |

## The leaderboard file

`scores.txt` keeps the best 10 finished games, one per line, best first:

```
name,net_worth_in_cents,seed,YYYY-MM-DD
Peem,1254300,42,2026-12-01
```

You can open and edit it in any text editor. Broken lines are skipped, and lines in the wrong order are sorted when the game loads them.
