#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../src/api.h"
#include "../src/rng.h"

/* api_handle's answer text is reused by the next call, so tests keep copies. */
static char *copy(const char *s) {
    char *c = malloc(strlen(s) + 1);
    assert(c != NULL);
    strcpy(c, s);
    return c;
}

static void test_unknown_paths_are_404(void) {
    const char *json = "untouched";
    assert(api_handle("GET", "/api/nope", "", &json) == 404);
    assert(json == NULL);
    assert(api_handle("GET", "/api/new", "", &json) == 404);    /* new is POST only */
    assert(api_call("GET", "/style.css", "") == NULL);
}

static void test_new_game_with_seed_and_name(void) {
    const char *json = NULL;
    assert(api_handle("POST", "/api/new", "seed=42&name=Mew%20TA", &json) == 200);
    assert(strncmp(json, "{\"ok\":true,", 11) == 0);
    assert(strstr(json, "\"seed\":42,") != NULL);
    assert(strstr(json, "\"day\":0,") != NULL);
    assert(strstr(json, "\"name\":\"Mew TA\"") != NULL);
}

static void test_trade_answers(void) {
    assert(api_call("POST", "/api/new", "seed=42") != NULL);

    const char *json = api_call("POST", "/api/buy", "stock=0&qty=5");
    assert(json != NULL && strncmp(json, "{\"ok\":true,\"message\":\"Bought 5 ", 31) == 0);

    json = api_call("POST", "/api/sell", "stock=1&qty=1");
    assert(json != NULL && strncmp(json, "{\"ok\":false,\"message\":\"You only own 0 ", 38) == 0);

    json = api_call("POST", "/api/buy", "stock=9&qty=1");
    assert(json != NULL && strstr(json, "Pick a stock and a whole number of shares.") != NULL);
}

static void test_same_seed_same_game(void) {
    api_call("POST", "/api/new", "seed=7");
    api_call("POST", "/api/next", "");
    char *first = copy(api_call("GET", "/api/state", ""));

    api_call("POST", "/api/new", "seed=7");
    api_call("POST", "/api/next", "");
    assert(strcmp(api_call("GET", "/api/state", ""), first) == 0);
    free(first);
}

/* A reloaded page gets its game back exactly, including the random numbers to come. */
static void test_snapshot_restores_the_game(void) {
    api_call("POST", "/api/new", "seed=42&name=Kai");
    api_call("POST", "/api/buy", "stock=2&qty=3");
    api_call("POST", "/api/next", "");

    size_t size = api_snapshot_size();
    void *saved = malloc(size);
    assert(saved != NULL);
    memcpy(saved, api_snapshot(), size);

    char *tomorrow = copy(api_call("POST", "/api/next", ""));

    /* Something else happens: another game, and the random numbers move on. */
    api_call("POST", "/api/new", "seed=99");
    rng_next();

    assert(api_restore(saved, size) == 1);
    assert(strcmp(api_call("POST", "/api/next", ""), tomorrow) == 0);

    free(tomorrow);
    free(saved);
}

static void test_restore_rejects_bad_snapshots(void) {
    api_call("POST", "/api/new", "seed=5");
    char *before = copy(api_call("GET", "/api/state", ""));

    size_t size = api_snapshot_size();
    unsigned char *bytes = malloc(size);
    assert(bytes != NULL);
    memcpy(bytes, api_snapshot(), size);

    assert(api_restore(NULL, size) == 0);
    assert(api_restore(bytes, size - 1) == 0);   /* from a different build */

    memset(bytes, 0xFF, size);                   /* garbage */
    assert(api_restore(bytes, size) == 0);

    assert(strcmp(api_call("GET", "/api/state", ""), before) == 0);   /* game untouched */
    free(bytes);
    free(before);
}

int main(void) {
    api_start();
    test_unknown_paths_are_404();
    test_new_game_with_seed_and_name();
    test_trade_answers();
    test_same_seed_same_game();
    test_snapshot_restores_the_game();
    test_restore_rejects_bad_snapshots();

    printf("test_api: ALL PASSED\n");
    return 0;
}
