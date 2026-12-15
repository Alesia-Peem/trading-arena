#ifndef API_H
#define API_H

#include <stddef.h>

/*
 * The game's JSON API: one game, the all-time top 10, and the answers the web
 * page asks for. Two front ends use it:
 *   - server.c  answers HTTP requests with it (./arena-server)
 *   - the browser build (`make wasm`) calls it directly from JavaScript,
 *     compiled to WebAssembly, so the page can run on a static host
 *
 * What can be asked:
 *   GET  /api/state             the whole game as JSON
 *   POST /api/new?seed=42       start a new game (seed and name are optional)
 *   POST /api/buy?stock=0&qty=5
 *   POST /api/sell?stock=0&qty=5
 *   POST /api/next              go to the next day
 *
 * Every answer has the same shape:
 *   { "ok": true/false, "message": "...", "state": { ...the whole game... } }
 */

#define API_MAX_SEED 2147483647L

/* Load the top 10 from scores.txt and start a game with a seed from the clock. */
void api_start(void);

/* Answer one request, e.g. "POST", "/api/buy", "stock=0&qty=5".
   Returns the HTTP status: 200 with the answer in *json, 404 when the path is not
   part of the API, 500 when the answer did not fit. *json stays valid until the
   next call. */
int api_handle(const char *method, const char *path, const char *query, const char **json);

/* The same, for the browser build: the JSON answer, or NULL when api_handle
   would not answer 200. */
const char *api_call(const char *method, const char *path, const char *query);

/* The browser build keeps your game when the page is reloaded: it saves these
   bytes (the game, the random number generator and whether the result is saved)
   and gives them back to api_restore. api_restore returns 1 if it used them, or
   0 if they came from a different version of the game and were ignored. */
const void *api_snapshot(void);
size_t api_snapshot_size(void);
int api_restore(const void *data, size_t size);

#endif
