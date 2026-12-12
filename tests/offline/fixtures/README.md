profile-v28.sqlite.gz is a synthetic, closed SQLite database created by the original unmodified
0.1.0 Store (schema 28) in an empty temporary directory. It contains one fictional project,
one chat, and one completed test message. It contains no sourced conversations, tokens or
browser state. The IPC regression unpacks a temporary copy and exercises the real migration.

`profile-v29.sqlite.gz` was generated using the delivered R1 Store before R2 migrations. Its single
fictional chat currently uses Ask and has exactly two finished replies, one sent before switching and
one after. R1 did not persist which mode applied to either reply. This fixture protects against
backfilling both with the latest setting or inventing a historical switch event.

`profile-v30.sqlite.gz` was generated using the delivered R2 Store and closed. It has one fictional Ask
chat, its saved mode-change marker, one confirmed fixture model/thinking choice, and one finished Ask
turn. R2's format has no configuration recovery field. R3 must not invent a failure or lose any audit data.
