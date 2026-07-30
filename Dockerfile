FROM golang:1.23 AS sql-bridge-builder
WORKDIR /build
COPY sql-bridge/ .
RUN CGO_ENABLED=0 go build -o sql-bridge -ldflags="-s -w" .

FROM golang:1.23 AS wal-agent-builder
WORKDIR /build
COPY wal-agent/go.mod wal-agent/go.sum ./
RUN go mod download
COPY wal-agent/ .
RUN CGO_ENABLED=0 go build -o wal-agent -ldflags="-s -w" ./cmd/wal-agent

FROM golang:1.23 AS replicator-builder
WORKDIR /build
COPY replicator/go.mod replicator/go.sum ./
RUN go mod download
COPY replicator/ .
RUN CGO_ENABLED=0 go build -o replicator -ldflags="-s -w" ./cmd/replicator

FROM docker.io/cloudflare/sandbox:0.12.1-python

USER root

COPY --from=sql-bridge-builder /build/sql-bridge /usr/local/bin/sql-bridge
COPY --from=wal-agent-builder /build/wal-agent /usr/local/bin/wal-agent
COPY --from=replicator-builder /build/replicator /usr/local/bin/replicator
RUN chmod +x /usr/local/bin/sql-bridge /usr/local/bin/wal-agent /usr/local/bin/replicator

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
    pgbackrest \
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

# Create pgBackRest directories
RUN mkdir -p /etc/pgbackrest /var/lib/pgbackrest /var/log/pgbackrest /var/spool/pgbackrest \
    && chown -R postgres:postgres /etc/pgbackrest /var/lib/pgbackrest /var/log/pgbackrest /var/spool/pgbackrest

COPY pgbouncer.ini /etc/pgbouncer/pgbouncer.ini

EXPOSE 5432 5433 5434

CMD ["sleep", "infinity"]
