CC = gcc
CFLAGS = -std=c99 -Wall -Wextra -Werror

# main.c (terminal game) and server.c (web game) each have their own main(),
# so they are kept out of LIB_SRC, the shared game code.
LIB_SRC = $(filter-out src/main.c src/server.c,$(wildcard src/*.c))
HEADERS = $(wildcard src/*.h)
TEST_SRC = $(wildcard tests/test_*.c)
TESTS = $(patsubst tests/test_%.c,tests/%_test,$(TEST_SRC))

# `make` builds only the terminal game: it works everywhere, including Windows (MinGW).
# The web server uses Mac/Linux sockets, so it has its own target: `make web`.
all: arena

# Terminal version:  ./arena [seed]
arena: src/main.c $(LIB_SRC) $(HEADERS)
	$(CC) $(CFLAGS) -o $@ src/main.c $(LIB_SRC)

# Web version:  ./arena-server [port]   then open http://localhost:8080
arena-server: src/server.c $(LIB_SRC) $(HEADERS)
	$(CC) $(CFLAGS) -o $@ src/server.c $(LIB_SRC)

tests/%_test: tests/test_%.c $(LIB_SRC) $(HEADERS)
	$(CC) $(CFLAGS) -o $@ $< $(LIB_SRC)

test: $(TESTS)
	@set -e; for t in $(TESTS); do ./$$t; done

# Build the server (if needed) and start it.
web: arena-server
	./arena-server

# Browser version for static hosts such as Vercel: the same game code, compiled to
# WebAssembly by Emscripten (emcc). Writes web/arena.js, which is committed to the
# repo because static hosts can't run emcc. Run it again after changing src/.
WASM_FLAGS = -O2 -sMODULARIZE -sEXPORT_NAME=createArena -sENVIRONMENT=web -sSINGLE_FILE \
	-sEXPORTED_FUNCTIONS=_api_start,_api_call,_api_snapshot,_api_snapshot_size,_api_restore,_malloc,_free \
	-sEXPORTED_RUNTIME_METHODS=ccall,FS,HEAPU8

wasm: web/arena.js

web/arena.js: $(LIB_SRC) $(HEADERS)
	emcc $(CFLAGS) $(WASM_FLAGS) -o $@ $(LIB_SRC)

clean:
	rm -f arena arena-server tests/*_test

.PHONY: all test web wasm clean
