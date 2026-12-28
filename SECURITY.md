# Security Policy

## Reporting a vulnerability

Report privately to **Public@numumu.com**.

Please do not open a public issue for a security problem. Include the affected version, the
reproduction steps, and what you believe the impact is.

## What to expect

- We confirm receipt.
- We investigate and tell you whether we consider the report a vulnerability.
- We do not promise a fixed response time or a fixed fix window.

## What this project stores, and how

- The memory database is a local SQLite file (`memory.db`) under the configured data directory.
  **It is not encrypted.** On POSIX the file inherits the process umask; on Windows it is a normal
  file in your user profile. Anyone who can read that file can read everything stored in it.
- Content derived from your sessions (messages, summaries, knowledge entries, world-model entries)
  is written to that database. Entries marked `private` are filtered at read time, not encrypted.
- No data is sent anywhere except to the model route you already use in DSH, and only when a
  summary or an extraction runs.

## Scope notes

- Reports about the unencrypted database are expected behaviour, not a vulnerability.
- Reports about another plugin's injected context appearing in memory are out of scope unless this
  plugin failed to filter it.
