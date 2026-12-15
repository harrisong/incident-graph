#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 --username postgres --dbname incident <<'SQL'
CREATE ROLE replicator WITH REPLICATION LOGIN;
CREATE ROLE investigator LOGIN;
GRANT CONNECT ON DATABASE incident TO investigator;
GRANT pg_read_all_stats TO investigator;
SQL
printf '\nhost replication replicator all trust\n' >> "$PGDATA/pg_hba.conf"
