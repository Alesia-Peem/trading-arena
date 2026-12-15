/*
 * Stock Trading Arena - web server
 *
 * A tiny HTTP server written with plain POSIX sockets. It runs the same game as
 * ./arena (through game.c) and lets a web page in your browser play it.
 *
 * Run:   ./arena-server          then open http://localhost:8080
 *        ./arena-server 9000     use another port
 *
 * On a web host: set ARENA_PUBLIC=1 to accept connections from other computers.
 * The host's PORT variable is used when no port is typed.
 *
 * What the browser can ask for:
 *   GET  /                      the web page   (web/index.html)
 *   GET  /style.css, /app.js    the page's style and code
 *   GET  /api/...               the game, answered by api.c (the list is in api.h)
 *
 * Safety: unless ARENA_PUBLIC=1, the server only listens on 127.0.0.1 (this
 * computer). It only serves the files listed in STATIC_FILES, so nobody can read
 * other files. There is ONE game: on a public host every visitor shares it.
 */

#define _POSIX_C_SOURCE 200809L

#include <arpa/inet.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include "api.h"
#include "input.h"

#define DEFAULT_PORT      8080
#define REQUEST_MAX       8192     /* biggest request we read */
#define READ_TIMEOUT_SECS 5        /* drop clients that connect but send nothing */

/* ======================================================================
 * Sending HTTP answers
 * ==================================================================== */

/* write() may send only part of the data, so keep going until it's all sent. */
static void send_all(int client, const char *data, size_t length) {
    while (length > 0) {
        ssize_t sent = write(client, data, length);
        if (sent <= 0) {
            return;   /* the browser hung up; nothing more to do */
        }
        data += sent;
        length -= (size_t)sent;
    }
}

static void send_response(int client, int status, const char *status_text,
                          const char *content_type, const char *body, size_t body_length) {
    char header[512];
    int header_length = snprintf(header, sizeof header,
        "HTTP/1.1 %d %s\r\n"
        "Content-Type: %s\r\n"
        "Content-Length: %zu\r\n"
        "Cache-Control: no-store\r\n"
        "Connection: close\r\n"
        "\r\n",
        status, status_text, content_type, body_length);

    send_all(client, header, (size_t)header_length);
    send_all(client, body, body_length);
}

static void send_text(int client, int status, const char *status_text, const char *message) {
    send_response(client, status, status_text, "text/plain; charset=utf-8", message, strlen(message));
}

/* ======================================================================
 * Web page files
 * ==================================================================== */

typedef struct {
    const char *url;
    const char *file;
    const char *content_type;
} StaticFile;

static const StaticFile STATIC_FILES[] = {
    { "/",          "web/index.html", "text/html; charset=utf-8" },
    { "/style.css", "web/style.css",  "text/css; charset=utf-8" },
    { "/app.js",    "web/app.js",     "text/javascript; charset=utf-8" },
    { "/vue.js",    "web/vue.global.prod.js", "text/javascript; charset=utf-8" },   /* Vue 3, saved in the repo */
};
#define NUM_STATIC_FILES (int)(sizeof STATIC_FILES / sizeof STATIC_FILES[0])

static int serve_static_file(int client, const char *path) {
    for (int i = 0; i < NUM_STATIC_FILES; i++) {
        if (strcmp(path, STATIC_FILES[i].url) != 0) {
            continue;
        }

        FILE *f = fopen(STATIC_FILES[i].file, "rb");
        if (f == NULL) {
            send_text(client, 404, "Not Found",
                      "Page file missing. Start ./arena-server from the trading-arena folder.");
            return 1;
        }

        static char body[256 * 1024];
        size_t length = fread(body, 1, sizeof body, f);
        fclose(f);
        send_response(client, 200, "OK", STATIC_FILES[i].content_type, body, length);
        return 1;
    }
    return 0;   /* not one of our files */
}

/* ======================================================================
 * Handling one browser request
 * ==================================================================== */

static void handle_client(int client) {
    char request[REQUEST_MAX];
    ssize_t length = read(client, request, sizeof request - 1);
    if (length <= 0) {
        return;
    }
    request[length] = '\0';

    /* First line looks like:  "POST /api/buy?stock=0&qty=5 HTTP/1.1" */
    char method[8];
    char target[1024];
    if (sscanf(request, "%7s %1023s", method, target) != 2) {
        send_text(client, 400, "Bad Request", "Bad request.");
        return;
    }

    /* Split "/api/buy?stock=0&qty=5" into path "/api/buy" and query "stock=0&qty=5". */
    char *query = strchr(target, '?');
    if (query != NULL) {
        *query = '\0';
        query++;
    } else {
        query = "";
    }
    const char *path = target;

    int is_get = (strcmp(method, "GET") == 0);

    const char *json;
    int status = api_handle(method, path, query, &json);

    if (status == 200) {
        send_response(client, 200, "OK", "application/json", json, strlen(json));
    } else if (status == 500) {
        send_text(client, 500, "Internal Server Error", "Answer too big.");
    } else if (is_get && serve_static_file(client, path)) {
        /* sent */
    } else {
        send_text(client, 404, "Not Found", "Not found.");
    }
}

/* ======================================================================
 * Starting the server
 * ==================================================================== */

static int open_listening_socket(int port, int is_public) {
    int server = socket(AF_INET, SOCK_STREAM, 0);
    if (server < 0) {
        perror("socket");
        return -1;
    }

    /* Lets you restart the server right away without "Address already in use". */
    int yes = 1;
    setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof yes);

    struct sockaddr_in address;
    memset(&address, 0, sizeof address);
    address.sin_family = AF_INET;
    address.sin_port = htons((unsigned short)port);
    /* 127.0.0.1 = this computer only; 0.0.0.0 = every network (for a web host). */
    inet_pton(AF_INET, is_public ? "0.0.0.0" : "127.0.0.1", &address.sin_addr);

    if (bind(server, (struct sockaddr *)&address, sizeof address) < 0) {
        perror("bind (is the port already in use?)");
        close(server);
        return -1;
    }
    if (listen(server, 16) < 0) {
        perror("listen");
        close(server);
        return -1;
    }
    return server;
}

int main(int argc, char **argv) {
    long port = DEFAULT_PORT;
    const char *port_text = argc > 1 ? argv[1] : getenv("PORT");
    if (port_text != NULL && !parse_long_in_range(port_text, 1024, 65535, &port)) {
        fprintf(stderr, "Port must be a number from 1024 to 65535.\n");
        return 1;
    }

    const char *public_text = getenv("ARENA_PUBLIC");
    int is_public = public_text != NULL && strcmp(public_text, "1") == 0;

    /* If the browser closes the connection early, don't let that kill the server. */
    signal(SIGPIPE, SIG_IGN);

    int server = open_listening_socket((int)port, is_public);
    if (server < 0) {
        return 1;
    }

    api_start();

    printf("Stock Trading Arena is running.\n");
    if (is_public) {
        printf("Public mode: listening on port %ld on all networks.\n", port);
    } else {
        printf("Open http://localhost:%ld in your browser. Press Ctrl+C to stop.\n", port);
    }
    fflush(stdout);

    for (;;) {
        int client = accept(server, NULL, NULL);
        if (client < 0) {
            continue;
        }

        struct timeval timeout = { READ_TIMEOUT_SECS, 0 };
        setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout);
        setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof timeout);

        handle_client(client);
        close(client);
    }
}
