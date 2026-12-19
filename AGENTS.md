# Pi Agent App

Electron desktop fork of `agegr/pi-web` (no HTTP server; renderer uses `window.pi` IPC and `pifile://`).

## Done

A change is done when `bash scripts/check.sh` passes: typecheck, lint, the unit tests and the build. CI and a Stop hook run the same script. It syncs `node_modules` with `package-lock.json` first, because a worktree can start with dependencies that lag the lockfile, which turns typecheck and the unit tests red before anyone has edited a file.

For a change to the UI or the main process, also run `npm run test:e2e`. It launches the built app with your real pi credentials (three specs send live prompts) and leaves `~/pi-cwd/<date>` in the home folder, so it stays out of the script above.
