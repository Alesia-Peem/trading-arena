/*
 * Stock Trading Arena - the game's JSON API (see api.h)
 *
 * Holds the one game being played and the all-time top 10, and turns them into
 * the JSON the web page reads. It does no networking: server.c sends these answers
 * over HTTP, and the browser build calls api_call() straight from JavaScript.
 */

#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#include "api.h"
#include "game.h"
#include "display.h"
#include "input.h"
#include "rng.h"
#include "scores.h"

#define RESPONSE_MAX 32768    /* biggest JSON answer we build */

static Game game;   /* the one game being played */

/* The all-time top 10 (scores.txt), and whether this game's result is saved yet. */
static ScoreEntry board[MAX_SCORES];
static int board_count = 0;
static int result_saved = 0;
static int your_place = 0;   /* your place on the board once saved, 0 = didn't make it */

/* ======================================================================
 * Building text (a growing string with overflow protection)
 * ==================================================================== */

typedef struct {
    char   data[RESPONSE_MAX];
    size_t length;
    int    overflowed;     /* set to 1 if we ran out of room */
} Text;

static void text_add(Text *t, const char *format, ...) {
    if (t->overflowed) {
        return;
    }
    size_t room = sizeof t->data - t->length;

    va_list args;
    va_start(args, format);
    int written = vsnprintf(t->data + t->length, room, format, args);
    va_end(args);

    if (written < 0 || (size_t)written >= room) {
        t->overflowed = 1;
        return;
    }
    t->length += (size_t)written;
}

/* Add a JSON string with quotes, escaping characters that would break JSON. */
static void text_add_json_string(Text *t, const char *s) {
    text_add(t, "\"");
    for (; *s != '\0'; s++) {
        unsigned char c = (unsigned char)*s;
        if (c == '"' || c == '\\') {
            text_add(t, "\\%c", c);
        } else if (c < 0x20) {
            text_add(t, "\\u%04x", c);
        } else {
            text_add(t, "%c", c);
        }
    }
    text_add(t, "\"");
}

/* ======================================================================
 * The game as JSON
 * ==================================================================== */

static const char *BOT_STRATEGY_TEXT[NUM_BOTS] = {
    "Buys dips below the average, sells at +10% or -8%",
    "Buys after two up days, sells on the first down day",
    "Trades small random amounts",
};

static void add_shares_array(Text *t, const long shares[NUM_STOCKS]) {
    text_add(t, "[");
    for (int s = 0; s < NUM_STOCKS; s++) {
        text_add(t, "%s%ld", s > 0 ? "," : "", shares[s]);
    }
    text_add(t, "]");
}

static void add_portfolio(Text *t, const Portfolio *p, const Market *m) {
    text_add(t, "\"name\":");
    text_add_json_string(t, p->name);
    text_add(t, ",\"cash\":%ld,\"netWorth\":%ld,\"feesPaid\":%ld,\"shares\":",
             p->cash, portfolio_value(p, m), p->fees_paid);
    add_shares_array(t, p->shares);

    /* How many shares of each stock this player can buy right now, fee included.
       Sent from C so the page's Max button uses exactly the game's rule. */
    text_add(t, ",\"maxAffordable\":[");
    for (int s = 0; s < NUM_STOCKS; s++) {
        text_add(t, "%s%ld", s > 0 ? "," : "", max_affordable(p, m, s));
    }
    text_add(t, "]");
}

/* Per stock: what you paid for the shares you hold, the average price, and profit/loss. */
static void add_holdings_pl(Text *t, const Portfolio *p, const Market *m) {
    text_add(t, ",\"avgCost\":[");
    for (int s = 0; s < NUM_STOCKS; s++) {
        text_add(t, "%s%ld", s > 0 ? "," : "", average_cost(p, s));
    }
    text_add(t, "],\"profitLoss\":[");
    for (int s = 0; s < NUM_STOCKS; s++) {
        text_add(t, "%s%ld", s > 0 ? "," : "", profit_loss(p, m, s));
    }
    text_add(t, "],\"costBasis\":");
    add_shares_array(t, p->cost_basis);
}

/* Your trades, oldest first. qty: + = bought, - = sold. */
static void add_trades(Text *t, const Game *g) {
    text_add(t, "\"tradeHistoryLimit\":%d,\"tradesOmitted\":%lu,\"trades\":[",
             MAX_TRADES, g->trades_omitted);
    for (int i = 0; i < g->trade_count; i++) {
        const Trade *tr = &g->trades[i];
        text_add(t, "%s{\"day\":%d,\"stock\":%d,\"qty\":%ld,\"price\":%ld,\"fee\":%ld}",
                 i > 0 ? "," : "", tr->day, tr->stock, tr->qty, tr->price, tr->fee);
    }
    text_add(t, "]");
}

/* The race: every player's net worth on each day so far. Player 0 is you. */
static void add_race(Text *t, const Game *g) {
    text_add(t, "\"race\":[");
    for (int pl = 0; pl < NUM_PLAYERS; pl++) {
        const Portfolio *p = pl == 0 ? &g->you : &g->bots[pl - 1].p;
        text_add(t, "%s{\"name\":", pl > 0 ? "," : "");
        text_add_json_string(t, p->name);
        text_add(t, ",\"isYou\":%s,\"worth\":[", pl == 0 ? "true" : "false");
        for (int d = 0; d < g->worth_len; d++) {
            text_add(t, "%s%ld", d > 0 ? "," : "", g->worth_history[pl][d]);
        }
        text_add(t, "]}");
    }
    text_add(t, "]");
}

/* The all-time top 10 from scores.txt. */
static void add_all_time(Text *t) {
    text_add(t, "\"allTime\":[");
    for (int i = 0; i < board_count; i++) {
        text_add(t, "%s{\"name\":", i > 0 ? "," : "");
        text_add_json_string(t, board[i].name);
        text_add(t, ",\"netWorth\":%ld,\"seed\":%lu,\"date\":", board[i].net_worth, board[i].seed);
        text_add_json_string(t, board[i].date);
        text_add(t, "}");
    }
    text_add(t, "],\"resultSaved\":%s,\"yourPlace\":%d", result_saved ? "true" : "false", your_place);
}

static void add_stocks(Text *t, const Market *m) {
    text_add(t, "\"stocks\":[");
    for (int i = 0; i < NUM_STOCKS; i++) {
        const Stock *s = &m->stocks[i];
        text_add(t, "%s{\"symbol\":", i > 0 ? "," : "");
        text_add_json_string(t, s->symbol);
        text_add(t, ",\"name\":");
        text_add_json_string(t, s->name);
        text_add(t, ",\"price\":%ld,\"volatilityBp\":%d,\"betaPct\":%d,\"history\":[",
                 s->price, s->volatility_bp, s->beta_pct);
        for (int d = 0; d < s->history_len; d++) {
            text_add(t, "%s%ld", d > 0 ? "," : "", s->history[d]);
        }
        text_add(t, "]}");
    }
    text_add(t, "]");
}

static void add_leaderboard(Text *t, const Game *g) {
    const Portfolio *players[NUM_BOTS + 1];
    players[0] = &g->you;
    for (int i = 0; i < NUM_BOTS; i++) {
        players[i + 1] = &g->bots[i].p;
    }

    int order[NUM_BOTS + 1];
    rank_by_value(players, NUM_BOTS + 1, &g->market, order);   /* same sort as the terminal */

    text_add(t, "\"leaderboard\":[");
    for (int rank = 0; rank < NUM_BOTS + 1; rank++) {
        const Portfolio *p = players[order[rank]];
        text_add(t, "%s{\"name\":", rank > 0 ? "," : "");
        text_add_json_string(t, p->name);
        text_add(t, ",\"isYou\":%s,\"netWorth\":%ld}",
                 order[rank] == 0 ? "true" : "false", portfolio_value(p, &g->market));
    }
    text_add(t, "]");
}

/* The market index and today's mood. */
static void add_market(Text *t, const Market *m) {
    text_add(t, "\"index\":%ld,\"indexStart\":%ld,\"marketEvent\":%d,\"indexHistory\":[",
             m->index, INDEX_START, m->market_event);
    for (int d = 0; d < m->index_history_len; d++) {
        text_add(t, "%s%ld", d > 0 ? "," : "", m->index_history[d]);
    }
    text_add(t, "]");
}

/* The end-of-game lesson, worked out by the same C code as the terminal version. */
static void add_lesson(Text *t, const Game *g) {
    const Market *m = &g->market;
    int best = best_stock(m);
    text_add(t, "\"lesson\":{\"bestStock\":%d,\"worstStock\":%d,\"holdBestValue\":%ld,"
                "\"followIndexValue\":%ld}",
             best, worst_stock(m), hold_value(&m->stocks[best], START_CASH),
             (long)((long long)START_CASH * m->index / INDEX_START));
}

static void add_performance(Text *t, const Game *g) {
    Performance p = analyze_performance(g);
    text_add(t, "\"performance\":{\"netWorth\":%ld,\"feesPaid\":%ld,\"cashDifference\":%ld,"
                "\"maxDrawdownBp\":%ld,\"peakWorth\":%ld,\"troughWorth\":%ld,"
                "\"peakDay\":%d,\"troughDay\":%d}",
             p.net_worth, p.fees_paid, p.cash_difference, p.max_drawdown_bp,
             p.drawdown_peak_worth, p.drawdown_trough_worth,
             p.drawdown_peak_day, p.drawdown_trough_day);
}

static void add_state(Text *t, const Game *g) {
    const Market *m = &g->market;

    text_add(t, "{\"seed\":%lu,\"day\":%d,\"numDays\":%d,\"gameOver\":%s,\"startCash\":%ld,\"feeBp\":%d,",
             g->seed, m->day, NUM_DAYS, game_is_over(g) ? "true" : "false", START_CASH, FEE_BP);
    add_market(t, m);
    text_add(t, ",");
    add_lesson(t, g);
    text_add(t, ",");
    add_performance(t, g);
    text_add(t, ",");
    text_add(t, "\"news\":");
    text_add_json_string(t, m->news);
    text_add(t, ",");

    add_stocks(t, m);

    text_add(t, ",\"you\":{");
    add_portfolio(t, &g->you, m);
    add_holdings_pl(t, &g->you, m);
    text_add(t, "},\"bots\":[");
    for (int i = 0; i < NUM_BOTS; i++) {
        text_add(t, "%s{", i > 0 ? "," : "");
        add_portfolio(t, &g->bots[i].p, m);
        text_add(t, ",\"strategy\":");
        text_add_json_string(t, BOT_STRATEGY_TEXT[i]);
        text_add(t, ",\"lastTrades\":");
        add_shares_array(t, g->bot_trades[i]);
        text_add(t, "}");
    }
    text_add(t, "],");

    add_leaderboard(t, g);
    text_add(t, ",");
    add_trades(t, g);
    text_add(t, ",");
    add_race(t, g);
    text_add(t, ",");
    add_all_time(t);
    text_add(t, "}");
}

/* ======================================================================
 * The answer: { "ok": ..., "message": "...", "state": {...} }
 * ==================================================================== */

static Text answer;

/* Build the answer. Returns 200, or 500 if it did not fit. */
static int make_answer(int ok, const char *message) {
    answer.length = 0;
    answer.overflowed = 0;

    text_add(&answer, "{\"ok\":%s,\"message\":", ok ? "true" : "false");
    text_add_json_string(&answer, message);
    text_add(&answer, ",\"state\":");
    add_state(&answer, &game);
    text_add(&answer, "}");

    return answer.overflowed ? 500 : 200;
}

/* ======================================================================
 * Reading the request
 * ==================================================================== */

/* Find "name=value" in a query like "stock=2&qty=10" and copy the value.
   Returns 1 if found. */
static int query_value(const char *query, const char *name, char *out, size_t out_size) {
    size_t name_length = strlen(name);
    const char *p = query;

    while (p != NULL && *p != '\0') {
        if (strncmp(p, name, name_length) == 0 && p[name_length] == '=') {
            const char *value = p + name_length + 1;
            size_t length = strcspn(value, "&");
            if (length >= out_size) {
                length = out_size - 1;
            }
            memcpy(out, value, length);
            out[length] = '\0';
            return 1;
        }
        p = strchr(p, '&');
        if (p != NULL) {
            p++;   /* skip the '&' */
        }
    }
    return 0;
}

/* Read a whole-number query value that must be from min to max. */
static int query_number(const char *query, const char *name, long min, long max, long *out) {
    char text[32];
    return query_value(query, name, text, sizeof text)
        && parse_long_in_range(text, min, max, out);
}

/* ======================================================================
 * The API actions
 * ==================================================================== */

static int api_new(const char *query) {
    long seed;
    if (!query_number(query, "seed", 0, API_MAX_SEED, &seed)) {
        seed = (long)(time(NULL) % API_MAX_SEED);
    }
    game_new(&game, (unsigned long)seed);
    result_saved = 0;
    your_place = 0;

    /* The player's name, sent URL-encoded, e.g. name=Mew%20TA */
    char raw[96];
    char decoded[96];
    if (query_value(query, "name", raw, sizeof raw)) {
        url_decode(raw, decoded, sizeof decoded);
        clean_name(decoded, game.you.name, sizeof game.you.name);
    }

    char message[64];
    snprintf(message, sizeof message, "New game started with seed %ld.", seed);
    return make_answer(1, message);
}

static int api_trade(const char *query, int is_buy) {
    long stock, qty;
    if (!query_number(query, "stock", 0, NUM_STOCKS - 1, &stock)
        || !query_number(query, "qty", 1, MAX_ORDER_QTY, &qty)) {
        return make_answer(0, "Pick a stock and a whole number of shares.");
    }

    const char *symbol = game.market.stocks[stock].symbol;
    long fees_before = game.you.fees_paid;
    int result = is_buy ? game_buy(&game, (int)stock, qty)
                        : game_sell(&game, (int)stock, qty);

    char message[96];
    switch (result) {
        case TRADE_OK:
        {
            char fee[32];
            format_money(game.you.fees_paid - fees_before, fee, sizeof fee);
            snprintf(message, sizeof message, "%s %ld %s (fee %s).",
                     is_buy ? "Bought" : "Sold", qty, symbol, fee);
        }
            break;
        case TRADE_NO_CASH:
            snprintf(message, sizeof message, "Not enough cash for %ld %s and the fee.", qty, symbol);
            break;
        case TRADE_NO_SHARES:
            snprintf(message, sizeof message, "You only own %ld %s.", game.you.shares[stock], symbol);
            break;
        case TRADE_GAME_OVER:
            snprintf(message, sizeof message, "The game is over. Start a new one.");
            break;
        default:
            snprintf(message, sizeof message, "Invalid order.");
            break;
    }
    return make_answer(result == TRADE_OK, message);
}

static int api_next(void) {
    if (game_is_over(&game)) {
        return make_answer(0, "The game is over. Start a new one.");
    }
    game_next_day(&game);

    /* The game just ended: add your result to the all-time top 10 and save the file. */
    if (game_is_over(&game) && !result_saved) {
        ScoreEntry e;
        scores_make_entry(&e, game.you.name, portfolio_value(&game.you, &game.market), game.seed);
        your_place = scores_add(board, &board_count, MAX_SCORES, &e);
        result_saved = 1;
        if (!scores_save(SCORES_FILE, board, board_count)) {
            return make_answer(0, "Game over, but scores.txt could not be saved.");
        }
    }
    return make_answer(1, "");
}

/* ======================================================================
 * Answering requests
 * ==================================================================== */

void api_start(void) {
    game_new(&game, (unsigned long)(time(NULL) % API_MAX_SEED));
    board_count = scores_load(SCORES_FILE, board, MAX_SCORES);
    result_saved = 0;
    your_place = 0;
}

int api_handle(const char *method, const char *path, const char *query, const char **json) {
    int is_get = (strcmp(method, "GET") == 0);
    int is_post = (strcmp(method, "POST") == 0);
    int status;

    if (is_get && strcmp(path, "/api/state") == 0) {
        status = make_answer(1, "");
    } else if (is_post && strcmp(path, "/api/new") == 0) {
        status = api_new(query);
    } else if (is_post && strcmp(path, "/api/buy") == 0) {
        status = api_trade(query, 1);
    } else if (is_post && strcmp(path, "/api/sell") == 0) {
        status = api_trade(query, 0);
    } else if (is_post && strcmp(path, "/api/next") == 0) {
        status = api_next();
    } else {
        status = 404;
    }

    *json = (status == 200) ? answer.data : NULL;
    return status;
}

const char *api_call(const char *method, const char *path, const char *query) {
    const char *json;
    return api_handle(method, path, query, &json) == 200 ? json : NULL;
}

/* ======================================================================
 * Saving and restoring a game (the browser build)
 * ==================================================================== */

#define SNAPSHOT_VERSION 1    /* change this when the saved data changes meaning */

typedef struct {
    int           version;
    unsigned long rng;
    int           result_saved;
    int           your_place;
    Game          game;
} Snapshot;

static Snapshot snapshot;

const void *api_snapshot(void) {
    memset(&snapshot, 0, sizeof snapshot);
    snapshot.version = SNAPSHOT_VERSION;
    snapshot.rng = rng_state();
    snapshot.result_saved = result_saved;
    snapshot.your_place = your_place;
    snapshot.game = game;
    return &snapshot;
}

size_t api_snapshot_size(void) {
    return sizeof snapshot;
}

/* 1 if the text ends inside its array, so printing it can't run past the end. */
static int ends_inside(const char *text, size_t size) {
    return memchr(text, '\0', size) != NULL;
}

static int count_ok(int n, int min, int max) {
    return n >= min && n <= max;
}

static int portfolio_ok(const Portfolio *p) {
    return ends_inside(p->name, sizeof p->name);
}

/* Saved data lives in the browser, where it can be damaged. Check every count and
   text the JSON code loops over before using it. */
static int snapshot_ok(const Snapshot *s) {
    const Game *g = &s->game;
    const Market *m = &g->market;

    if (s->version != SNAPSHOT_VERSION
        || !count_ok(s->result_saved, 0, 1)
        || !count_ok(s->your_place, 0, MAX_SCORES)
        || !count_ok(m->day, 0, NUM_DAYS)
        || !count_ok(m->index_history_len, 1, MAX_HISTORY)
        || !count_ok(g->trade_count, 0, MAX_TRADES)
        || !count_ok(g->worth_len, 1, MAX_HISTORY)
        || !ends_inside(m->news, sizeof m->news)
        || !portfolio_ok(&g->you)) {
        return 0;
    }
    for (int i = 0; i < NUM_STOCKS; i++) {
        const Stock *st = &m->stocks[i];
        if (!count_ok(st->history_len, 1, MAX_HISTORY)
            || !ends_inside(st->symbol, sizeof st->symbol)
            || !ends_inside(st->name, sizeof st->name)) {
            return 0;
        }
    }
    for (int i = 0; i < NUM_BOTS; i++) {
        if (!portfolio_ok(&g->bots[i].p)) {
            return 0;
        }
    }
    for (int i = 0; i < g->trade_count; i++) {
        if (!count_ok(g->trades[i].stock, 0, NUM_STOCKS - 1)) {
            return 0;
        }
    }
    return 1;
}

int api_restore(const void *data, size_t size) {
    static Snapshot s;   /* static: a Game is big */
    if (data == NULL || size != sizeof s) {
        return 0;
    }
    memcpy(&s, data, sizeof s);
    if (!snapshot_ok(&s)) {
        return 0;
    }
    game = s.game;
    rng_seed(s.rng);
    result_saved = s.result_saved;
    your_place = s.your_place;
    return 1;
}
