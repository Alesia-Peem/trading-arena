# Builds the C web server and runs it on a web host.
FROM gcc:14-bookworm AS build
WORKDIR /app
COPY Makefile ./
COPY src ./src
COPY tests ./tests
RUN make test && make arena-server

FROM debian:bookworm-slim
WORKDIR /app
COPY --from=build /app/arena-server ./
COPY web ./web
RUN useradd --system arena && chown arena /app
USER arena
ENV ARENA_PUBLIC=1
CMD ["./arena-server"]
