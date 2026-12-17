# Our Postgres image (M7 PR 5; decision 0093): the official one, plus pgBackRest (MIT) from the PostgreSQL apt
# repository the official image already uses, and tini to reap the backup schedule. Built by Compose and Coolify from
# this folder; CI builds it and runs deploy/backup/test.sh against it. Without BACKUP_REPO it's plain Postgres.
FROM postgres:17.6

RUN apt-get update \
 && apt-get install -y --no-install-recommends pgbackrest tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /var/log/pgbackrest /var/spool/pgbackrest /tmp/pgbackrest \
 && chown postgres:postgres /var/log/pgbackrest /var/spool/pgbackrest /tmp/pgbackrest

COPY --chmod=755 backup-env.sh pg-backups.sh postgres-entrypoint.sh /usr/local/bin/

ENTRYPOINT ["tini", "--", "postgres-entrypoint.sh"]
STOPSIGNAL SIGINT
CMD ["postgres"]
