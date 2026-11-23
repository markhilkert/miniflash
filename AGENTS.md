# AGENTS.md

- Keep personal data, private cards, credentials, and runtime artifacts out of commits and GitHub, including issues, pull requests, and attachments. Keep local config, decks, exports and backups, SQLite databases and sidecars, logs, and credentials outside the repository and the served `static/` directory.
- Use only reviewed synthetic data for committed examples and test fixtures.
- Review staged paths and content with `git diff --cached --name-status` and `git diff --cached` before committing and before any push. Verify the effective author and committer with `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT`, then check both identities recorded in every outgoing commit. Ask before pushing.
