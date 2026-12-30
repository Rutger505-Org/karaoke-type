set -euo pipefail

# The two servers have different time zones, which changes how the same moment is written.
export PGTZ=UTC

if [ "$(psql "$DATABASE_URL" -XAtc "SELECT to_regclass('drizzle.copied') IS NOT NULL")" = t ]; then
  echo "[copy-database] already copied, skipping"
  exit 0
fi

# Row counts and a hash of every value per table, and the position of every sequence.
fingerprint() {
  local query
  query=$(psql "$1" -XAt -v ON_ERROR_STOP=1 <<'SQL'
SELECT format($$SELECT %L, count(*), md5(coalesce(string_agg(t::text, E'\n' ORDER BY t::text COLLATE "C"), '')) FROM %I.%I t;$$,
  schemaname || '.' || tablename, schemaname, tablename)
FROM pg_tables WHERE schemaname IN ('public', 'drizzle') ORDER BY schemaname, tablename;
SELECT format('SELECT %L, last_value, is_called FROM %I.%I;', schemaname || '.' || sequencename, schemaname, sequencename)
FROM pg_sequences WHERE schemaname IN ('public', 'drizzle') ORDER BY schemaname, sequencename;
SQL
  )
  psql "$1" -XAt -v ON_ERROR_STOP=1 <<<"$query"
}

fingerprint "$PREVIOUS_DATABASE_URL" >/tmp/before
pg_dump --no-owner --no-privileges --schema=public --schema=drizzle "$PREVIOUS_DATABASE_URL" >/tmp/dump.sql

# The app starts after this script succeeds, so without the marker there is nothing but a failed attempt to replace.
{
  echo 'SET client_min_messages = warning;'
  echo 'DROP SCHEMA IF EXISTS public, drizzle CASCADE;'
  cat /tmp/dump.sql
} | psql "$DATABASE_URL" -Xq --single-transaction -v ON_ERROR_STOP=1 -o /dev/null

fingerprint "$DATABASE_URL" >/tmp/after
if ! differences=$(diff /tmp/before /tmp/after); then
  echo "[copy-database] the copy differs from the source, nothing starts on it:" >&2
  grep '^[<>]' <<<"$differences" | cut -d'|' -f1-2 >&2
  exit 1
fi

psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c 'CREATE TABLE drizzle.copied (at timestamptz NOT NULL DEFAULT now()); INSERT INTO drizzle.copied DEFAULT VALUES'
echo "[copy-database] copied and compared:"
cut -d'|' -f1-2 /tmp/after
