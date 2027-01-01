# Package Architecture & Licensing

`memory-portal-team-server` is an open-source standalone HTTP `/v4` and SQLite team memory service distributed under the MIT License (see `LICENSE`).

It uses the `membridge-team/v4` SQLite storage format identifier (preserved for v4 store compatibility) together with a `portal-format.json` (`{kind:'team',version:4}`) marker, implementing the v4 card, evidence, feedback, link, visibility, semantic-search, and human-management contracts. Legacy `/v3*` requests return HTTP `410 unsupported_protocol`, and legacy or foreign non-empty data directories are refused untouched.

Source tests live in the monorepo and are excluded from published archives by the package boundary. The package has zero third-party npm runtime dependencies; local-embedding runtime assets and third-party notices are documented in `THIRD_PARTY_NOTICES.md`.
