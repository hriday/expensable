FROM alpine:3.20
RUN apk add --no-cache bash postgresql16-client age tzdata su-exec
COPY backup.sh /backup.sh
COPY crontab /etc/crontabs/root
RUN chmod +x /backup.sh
# L12: busybox crond needs to run as root to schedule/fork jobs at all (verified: it silently
# never fires them when started as a non-root user), so crond itself stays root (it does
# nothing but sleep/fork). The crontab line below drops to `nobody` via su-exec BEFORE
# backup.sh ever touches the network, the Postgres dump, or the encryption key — that's the
# process that actually handles sensitive data, and it never runs as root. Pre-create
# /backups owned by `nobody` so the su-exec'd job can write into it (and so the FIRST time a
# fresh named volume is mounted there, Docker copies this ownership onto the new volume).
RUN mkdir -p /backups && chown nobody:nobody /backups
CMD ["crond", "-f", "-l", "2"]
