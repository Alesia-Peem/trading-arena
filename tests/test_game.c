#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../src/game.h"

/* ---------- Trade history ---------- */

static void test_trades_are_recorded(void) {
    static Game g;   /* static: Game is big */
    game_new(&g, 42);
    long price = g.market.stocks[1].price;

    assert(game_buy(&g, 1, 5) == TRADE_OK);
    assert(g.trade_count == 1);
    assert(g.trades[0].day == 0);
    assert(g.trades[0].stock == 1);
    assert(g.trades[0].qty == 5);                       /* + = bought */
    assert(g.trades[0].price == price);
    assert(g.trades[0].fee == trade_fee(5 * price));

    game_next_day(&g);
    assert(game_sell(&g, 1, 2) == TRADE_OK);
    assert(g.trade_count == 2);
    assert(g.trades[1].day == 1);
    assert(g.trades[1].qty == -2);                      /* - = sold */
    assert(g.trades[1].price == g.market.stocks[1].price);
}

static void test_failed_trades_are_not_recorded(void) {
    static Game g;
    game_new(&g, 42);

    assert(game_sell(&g, 0, 1) == TRADE_NO_SHARES);
    assert(game_buy(&g, 0, MAX_ORDER_QTY) == TRADE_NO_CASH);
    assert(game_buy(&g, 9, 1) == TRADE_BAD_INPUT);
    assert(g.trade_count == 0);
}

static void test_trade_log_full_still_trades(void) {
    static Game g;
    game_new(&g, 42);
    for (int i = 0; i < MAX_TRADES + 5; i++) {
        assert(game_buy(&g, 4, i % 3 + 1) == TRADE_OK);
    }
    assert(g.trade_count == MAX_TRADES);
    assert(g.trades_omitted == 5);
    long bought = 0, fees = 0;
    for (int i = 0; i < MAX_TRADES + 5; i++) {
        long qty = i % 3 + 1;
        bought += qty;
        fees += trade_fee(qty * 1500);
        if (i >= 5) {
            assert(g.trades[i - 5].qty == qty);
            assert(g.trades[i - 5].fee == trade_fee(qty * 1500));
        }
    }
    assert(g.you.shares[4] == bought);
    assert(g.you.cash == START_CASH - bought * 1500 - fees);
    assert(g.you.fees_paid == fees);
    assert(game_sell(&g, 4, 1) == TRADE_OK);
    assert(g.trades_omitted == 6);
    assert(g.trades[MAX_TRADES - 1].qty == -1);
    static Game before;
    before = g;
    assert(game_sell(&g, 4, MAX_ORDER_QTY) == TRADE_NO_SHARES);
    assert(memcmp(&g, &before, sizeof g) == 0);
    game_new(&g, 42);
    assert(g.trade_count == 0 && g.trades_omitted == 0);
}

static void test_finished_game_rejects_trades_without_changes(void) {
    static Game g, before;
    game_new(&g, 1);
    assert(game_buy(&g, 0, 1) == TRADE_OK);
    for (int day = 0; day < NUM_DAYS; day++) game_next_day(&g);
    before = g;
    assert(game_buy(&g, 0, 1) == TRADE_GAME_OVER);
    assert(game_sell(&g, 0, 1) == TRADE_GAME_OVER);
    assert(memcmp(&g, &before, sizeof g) == 0);
    g.market.day++;
    before = g;
    assert(game_buy(&g, 0, 1) == TRADE_GAME_OVER);
    assert(game_sell(&g, 0, 1) == TRADE_GAME_OVER);
    assert(memcmp(&g, &before, sizeof g) == 0);
}

static void test_performance_cash_fees_and_current_value(void) {
    static Game g;
    game_new(&g, 1);
    Performance p = analyze_performance(&g);
    assert(p.net_worth == START_CASH && p.cash_difference == 0);
    assert(p.fees_paid == 0 && p.max_drawdown_bp == 0);
    assert(game_buy(&g, 3, 49) == TRADE_OK);
    p = analyze_performance(&g);
    assert(p.net_worth == 998530 && p.cash_difference == -1470);
    assert(p.fees_paid == 1470 && p.max_drawdown_bp == 14);
    assert(p.drawdown_peak_worth == START_CASH && p.drawdown_trough_worth == 998530);
    assert(p.drawdown_peak_day == 0 && p.drawdown_trough_day == 0);
}

static void test_performance_drawdown_uses_an_earlier_peak(void) {
    static Game g;
    game_new(&g, 1);
    long values[] = {1000000, 1200000, 900000, 1300000, 1040000};
    memcpy(g.worth_history[0], values, sizeof values);
    g.worth_len = 5;
    g.market.day = 4;
    g.you.cash = 1400000;  /* a later recovery must not erase the earlier drop */
    Performance p = analyze_performance(&g);
    assert(p.max_drawdown_bp == 2500);
    assert(p.drawdown_peak_day == 1 && p.drawdown_trough_day == 2);
    assert(p.drawdown_peak_worth == 1200000 && p.drawdown_trough_worth == 900000);
    assert(p.cash_difference == 400000);
}

static void test_performance_compares_percent_not_money(void) {
    static Game g;
    game_new(&g, 1);
    long values[] = {1000000, 900000, 2000000, 1850000};
    memcpy(g.worth_history[0], values, sizeof values);
    g.worth_len = 4;
    g.market.day = 3;
    g.you.cash = 1850000;
    Performance p = analyze_performance(&g);
    assert(p.max_drawdown_bp == 1000); /* 10% beats the later, larger 1500.00 loss at 7.5% */
    assert(p.drawdown_peak_day == 0 && p.drawdown_trough_day == 1);
}

static void test_performance_rising_history_and_tiny_drop(void) {
    static Game g;
    game_new(&g, 1);
    g.worth_history[0][1] = 1100000;
    g.worth_len = 2;
    g.market.day = 1;
    g.you.cash = 1200000;
    Performance p = analyze_performance(&g);
    assert(p.max_drawdown_bp == 0);
    assert(p.drawdown_peak_worth == p.drawdown_trough_worth);
    game_new(&g, 1);
    g.you.cash--;
    p = analyze_performance(&g);
    assert(p.max_drawdown_bp == 0); /* less than one basis point, but still a real fall */
    assert(p.drawdown_peak_worth - p.drawdown_trough_worth == 1);
}

/* ---------- The race: net worth every day ---------- */

static void test_worth_history_every_day(void) {
    static Game g;
    game_new(&g, 7);
    assert(g.worth_len == 1);
    for (int player = 0; player < NUM_PLAYERS; player++) {
        assert(g.worth_history[player][0] == START_CASH);
    }

    for (int day = 0; day < NUM_DAYS; day++) {
        game_next_day(&g);
    }
    assert(g.worth_len == NUM_DAYS + 1);
    assert(g.worth_history[0][NUM_DAYS] == portfolio_value(&g.you, &g.market));
    assert(g.worth_history[1][NUM_DAYS] == portfolio_value(&g.bots[0].p, &g.market));

    game_next_day(&g);                                    /* game over: nothing more is added */
    assert(g.worth_len == NUM_DAYS + 1);
}

int main(void) {
    test_trades_are_recorded();
    test_failed_trades_are_not_recorded();
    test_trade_log_full_still_trades();
    test_finished_game_rejects_trades_without_changes();
    test_performance_cash_fees_and_current_value();
    test_performance_drawdown_uses_an_earlier_peak();
    test_performance_compares_percent_not_money();
    test_performance_rising_history_and_tiny_drop();
    test_worth_history_every_day();

    printf("test_game: ALL PASSED\n");
    return 0;
}
