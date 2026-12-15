# Security model

[← Back to the README](../README.en.md)

- Binds to `127.0.0.1` by default; nothing on the network can reach it.
- LAN mode (`HOST=0.0.0.0`) refuses to start without a passcode, and the passcode then
  applies to every request, localhost included. Plain HTTP: use it on networks you trust, or
  put it behind an HTTPS overlay network. See [docs/lan-access.md](lan-access.md).
- Host allow-list (DNS rebinding), same-origin checks on every write (CSRF), body size
  limits, local-only redirects, restrictive security headers, an access log.
- `/mcp` (agent access) takes bearer tokens only, never the session cookie, scoped read or
  read+write, stored hashed and revocable; browser cross-site requests to it are refused.
- No accounts, no read-only mode in the web UI, no encryption at rest: protect the machine
  and the data directory.

Threat model, known limitations and how to report a vulnerability: [SECURITY.md](../SECURITY.md).
