# Reporting a security issue

Email **help@mewa.site** with the affected component or commit, expected behavior, and a minimal description of the impact. Use a synthetic account or an isolated test instance for examples. Remove tokens, private conversations, database contents and identifying details from attachments.

The maintainers can use this channel to coordinate a fix and disclosure. For ordinary bugs or feature requests, open a GitHub issue.

## Operating your own instance

Keep your runtime environment and backups outside Git. Set `MEWA_ADMIN_EMAIL` to a mailbox you control if enabling administrator access. Production sign-in requires HTTPS and stable authentication secrets. Use the [deployment guide](docs/deployment.md) for reverse proxy, database and backup configuration.
