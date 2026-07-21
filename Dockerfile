FROM golang:1.23 AS builder
WORKDIR /build
COPY sql-bridge/ .
RUN CGO_ENABLED=0 go build -o sql-bridge -ldflags="-s -w" .

FROM docker.io/cloudflare/sandbox:0.12.1-python

USER root

COPY --from=builder /build/sql-bridge /usr/local/bin/sql-bridge

# Install PostgreSQL 16 from official apt repo
RUN apt-get update && apt-get install -y curl gnupg lsb-release login \
    && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    | gpg --dearmor -o /usr/share/keyrings/postgresql-archive-keyring.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/postgresql-archive-keyring.gpg] http://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" \
    > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y \
    postgresql-16 \
    postgresql-contrib-16 \
    postgresql-client-16 \
    pgbouncer \
    postgresql-16-pgvector \
    postgresql-16-postgis-3 \
    postgresql-16-pgrouting \
    postgresql-16-cron \
    postgresql-16-partman \
    postgresql-16-repack \
    postgresql-16-hypopg \
    postgresql-16-pg-hint-plan \
    postgresql-16-pgaudit \
    postgresql-16-h3 \
    postgresql-16-rum \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s /usr/lib/postgresql/16/bin/* /usr/local/bin/

# WAL-G — statically linked Go binary from GitHub releases
RUN curl -fsSL https://github.com/wal-g/wal-g/releases/download/v3.0.8/wal-g-pg-20.04-amd64.tar.gz \
  | tar -xz -C /usr/local/bin/ wal-g-pg-20.04-amd64 \
  && mv /usr/local/bin/wal-g-pg-20.04-amd64 /usr/local/bin/wal-g \
  && chmod +x /usr/local/bin/wal-g

COPY pgbouncer.ini /etc/pgbouncer/pgbouncer.ini

EXPOSE 5432 5433 5434

CMD ["sleep", "infinity"]
