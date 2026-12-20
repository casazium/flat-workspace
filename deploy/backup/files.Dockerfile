# The backup service (M7 PR 5; decision 0093): restic (BSD-2-Clause) for the attachments every 15 minutes and for the
# database's nightly pg_dump, both to the bucket, each kept 35 days. It mounts the attachments and reaches
# Postgres over the network. Without BACKUP_REPO it waits and does nothing.
FROM alpine:3.22

RUN apk upgrade --no-cache && apk add --no-cache bash restic postgresql17-client tini tzdata ca-certificates

COPY --chmod=755 backup-env.sh files-backups.sh /usr/local/bin/

# Not root: the server's own user and group (node, 1000 in its image), which own the attachments, so backing up can
# read them and a restore writes files the server owns. A new volume mounted here first takes this folder's owner.
RUN addgroup -g 1000 app && adduser -D -u 1000 -G app app && \
    mkdir -p /var/lib/attachments && chown app:app /var/lib/attachments && chmod 700 /var/lib/attachments

# restic's cache of the repository's index and trees, on a volume of its own (decision 0115). Without it, each new
# container downloads them all from the bucket again, which counts against the bucket's daily free downloads.
ENV RESTIC_CACHE_DIR=/var/cache/restic
RUN mkdir -p /var/cache/restic && chown app:app /var/cache/restic && chmod 700 /var/cache/restic
USER app

# -g: a stop reaches restic too, which then removes its lock rather than leaving it for the next run.
ENTRYPOINT ["tini", "-g", "--", "files-backups.sh"]
CMD ["schedule"]
