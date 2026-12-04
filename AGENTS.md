# Pi Agent App

Electron desktop fork of `agegr/pi-web` (no HTTP server; renderer uses `window.pi` IPC and `pifile://`).

- Vocabulary: `GLOSSARY.md`
- Decisions: `docs/adr/` (`0003` Electron host, `0004` forked renderer, `0005` independent repo)
- Checks: `npm run typecheck`, `npm run lint`, `npm run build`, `npm test`
