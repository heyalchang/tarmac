# CLAUDE.md — Tarmac

## Role

Tarmac is a launchd visibility layer for macOS. It discovers user launch agents and makes their runtime state, schedules, logs, scripts, and health legible through a dashboard, HTTP API, and CLI without owning the jobs or their schedules.

## File map

- `index.ts` — service entry point and `/health` route.
- `launchd.ts` — plist parsing, launchctl state, inventory, audit, controls, logs, and script detection.
- `launchd.html` — desktop dashboard with job list, detail pane, calendar, and tabbed run/log/script viewer.
- `mobile.html` — mobile dashboard.
- `shared.js`, `shared.css` — helpers and base styles both dashboards load (served at `/shared.js`, `/shared.css`).
- `tarmac` — CLI over the same HTTP API.
- `launchd.test.ts` — Vitest coverage for classifiers, parsing helpers, audit helpers, and route safeguards.
- `scripts/smoke-check.mjs` — live-service smoke check.
- `launchd/tarmac.plist.example` — generic launchd service template. The installed plist is a real file in `~/Library/LaunchAgents/`, not kept in this repo.
- `contrib/` — reference `run-job` and `run-dir` scheduled-job wrappers.
- `DEPLOY.md` — launchd restart, reload, smoke-check, and rollback procedure.

## Architecture

The Hono service scans `~/Library/LaunchAgents`, parses plists through `plutil`, and joins them with `launchctl list` state. Configured label prefixes classify owned services and cron jobs; everything else is third-party. Inventory health distinguishes running, failed, loaded-idle, and not-loaded jobs. Registry matching is optional; it links services to their ports, and registry auditing belongs to Service Hub. Scheduled-job state can be enriched from an append-only jobs JSONL file. The audit checks failed and stale jobs, stale code, idle keep-alive services, jobs of any label listening on ports outside the registry, missing programs and wrapper targets, orphaned plists, sustained failures, optional Node executable drift, and jobs-log rotation health. The dashboard and CLI consume the same HTTP routes, and control routes use `launchctl bootstrap`, `bootout`, and `kickstart` for user agents.

## Working in this repo

- **Read file contents with the Read tool, not the shell.** `cat`/`head`/`tail`/`sed`/`awk` — and `python3 -c "open(...)"` / `json.load(open(...))` — to dump a file's contents is a soft flag that can trip a policy monitor. It's a hygiene nudge, not a safety issue, but avoid it for that reason. This includes structured tool/workflow output: `Read` the `.output` or `journal.jsonl` file directly instead of parsing it through an ad-hoc `python3 -c`. (`jq`/`grep` over a file for a real query is fine — the flag is about using a shell interpreter as a file reader.)

## Gotchas

- **KeepAlive** can be a boolean or a conditional dictionary such as `{SuccessfulExit: false}`; inventory uses `!!plist.KeepAlive`.
- **Label is not necessarily the plist filename.** Always prefer the plist's `Label` value.
- **`run-job` keys jobs.jsonl on its `<job-name>` argument, not the command.** `getJobLogNames()` returns that argument for `run-job` and directory filenames for `run-dir`.
- **`run-job` writes stdout only on failure.** A successful wrapped job can leave `StandardOutPath` with a frozen mtime, so jobs.jsonl is the primary last-run signal.
- **`lsof` requires `-a` and the absolute path `/usr/sbin/lsof`.** Without `-a`, selectors are ORed; launchd's PATH may not include `/usr/sbin`.
- **tsx `--eval` runs CommonJS.** Use dynamic import when checking the module: `node_modules/.bin/tsx --eval 'import("./launchd.ts").then(()=>console.log("loads"))'`.

## Validation

```bash
npm test
npm run typecheck
npm run smoke
```

`npm run smoke` requires a running tarmac service.

## Open items

1. FS- and launchctl-touching paths such as inventory collection, log tailing, and controls still have thin automated coverage.
2. Services could optionally expose domain-specific `/api/checks` data for tarmac to surface beyond process health.
3. A conversational dashboard input could delegate natural-language operations to an agent that uses the tarmac CLI.
