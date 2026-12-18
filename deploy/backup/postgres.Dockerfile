# Our Postgres image (M7 PR 5; decision 0093): the official one, plus pgBackRest (MIT) from the PostgreSQL apt
# repository the official image already uses, and tini to reap the backup schedule. Built by Compose and Coolify from
# this folder; CI builds it and runs deploy/backup/test.sh against it. Without BACKUP_REPO it's plain Postgres.
# ca-certificates by name: pgBackRest verifies the bucket's TLS certificate, and --no-install-recommends leaves them
# out (the first run against the real bucket, M7 PR 7b, failed on that).
# Postgres 17's newest minor release, which carries its security fixes: a minor release needs no dump or restore. On
# Debian trixie, named: a new Debian release brings a new glibc, whose collation changes can corrupt text indexes, so
# moving to one is a decision with a REINDEX, never a routine rebuild (M7 PR 6).
FROM postgres:17-trixie

RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends pgbackrest tini ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /var/log/pgbackrest /var/spool/pgbackrest /tmp/pgbackrest \
 && chown postgres:postgres /var/log/pgbackrest /var/spool/pgbackrest /tmp/pgbackrest

COPY --chmod=755 backup-env.sh pg-backups.sh postgres-entrypoint.sh /usr/local/bin/

ENTRYPOINT ["tini", "--", "postgres-entrypoint.sh"]
STOPSIGNAL SIGINT
CMD ["postgres"]
