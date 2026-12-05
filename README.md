# tarmac

Tarmac is a macOS launchd dashboard and CLI. It inventories user launch agents, shows runtime health and schedules, renders a calendar, starts and stops jobs, tails logs, detects code newer than running processes, and audits failures, stale jobs, jobs listening on ports the registry doesn't list, missing targets, orphaned plists, sustained script failures, optional Node-version drift, and log rotation health.

## Install

### Homebrew (recommended)

```bash
brew install heyalchang/tap/tarmac
brew services start tarmac
```

Open `http://localhost:9111`, or run `tarmac list` / `tarmac audit`.

*(If you run [Service Hub](https://github.com/heyalchang/service-hub), you can register `tarmac-server` via `/register-service` instead of `brew services start tarmac`.)*

### From source

Requires macOS, Node 24.x (enforced via `engines` + `engine-strict`), and `jq` for the `tarmac` CLI:

```bash
npm install
npm run start
```

Open `http://localhost:9111`.

## Install as a launchd service (manual)

Copy `launchd/tarmac.plist.example` and fill in the placeholders: `__USERNAME__`, `__HOME__`, `__NODE__`, and `__REPO__` are the launchd label username, absolute home directory, absolute Node executable path, and the absolute path to this checkout. Create the log directory, then copy the completed plist into `~/Library/LaunchAgents/` (a real file, not a symlink into the checkout) and load it:

```bash
LABEL="com.$(id -un).tarmac"
cp launchd/tarmac.plist.example "$HOME/Library/LaunchAgents/$LABEL.plist"
# edit ~/Library/LaunchAgents/$LABEL.plist — replace __USERNAME__, __HOME__, __NODE__, __REPO__
mkdir -p logs
plutil -lint "$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$LABEL.plist"
```

The example plist includes a commented block for optional tarmac settings.

## CLI

The `tarmac` script talks to the HTTP API at `TARMAC_URL`, defaulting to `http://localhost:9111`.

```text
tarmac list [--json]           List jobs grouped by category
tarmac status <label> [--json] Show one job; partial labels are accepted
tarmac logs <label> [stderr]   Tail stdout or stderr
tarmac script <label>          Show detected script content
tarmac start <label>           Load a job
tarmac stop <label>            Unload a job
tarmac restart <label>         Kill and restart a job
tarmac run <label>             Trigger a job without killing it
tarmac audit [--json]          Run the health audit
```

## HTTP API

- `GET /health` — service health
- `GET /api/inventory` — jobs, summary statistics, home directory, and owned label prefixes
- `GET /api/audit` — audit summary, issues, and incomplete checks
- `GET /api/:label/script` — detected direct program, `run-job`, or `run-dir` scripts
- `GET /api/:label/runs` — recent structured scheduled-job runs
- `GET /api/:label/log?which=stdout|stderr&lines=N` — tail a job log
- `POST /api/:label/start` — bootstrap a job
- `POST /api/:label/stop` — boot out a job
- `POST /api/:label/restart` — kill and restart a job
- `POST /api/:label/run` — trigger a job

The dashboard is served at `/`; the mobile layout is served at `/mobile`.

## Configuration

| Variable | Default | Behavior when absent |
| --- | --- | --- |
| `PORT` | `9111` | The server and built-in CORS origins use port 9111. |
| `TARMAC_LABEL_PREFIXES` | `com.<current username>.` | Labels under the derived prefix are treated as owned services; `<prefix>cron.*` labels are scheduled jobs. A comma-separated value replaces the default. |
| `TARMAC_ORIGIN` | none | Only `http://localhost:<PORT>` and `http://127.0.0.1:<PORT>` are accepted as POST origins. Add comma-separated origins for other hostnames. |
| `TARMAC_EXPECTED_NODE` | none | Node executable drift checking is disabled. Set a path substring such as `/node@24/` to enable it. |
| `TARMAC_JOBS_LOG` | `~/launchd-jobs/logs/jobs.jsonl` | Structured run history uses the default path. |
| `TARMAC_REGISTRY` | `~/.config/service-hub/registry.json` | Registry matching uses the default path. Shows each service's port and link, and the audit reports any job listening on a port the registry doesn't list. If the file does not exist, both are skipped. Service Hub (`service-hub check`) owns registry auditing. |
| `TARMAC_KNOWN_LISTENERS` | none | Comma-separated labels expected to listen on ports outside the registry; the audit doesn't report them. |
| `TARMAC_SKIP_STALE_CHECK` | none | Comma-separated labels whose stale-code check is skipped (for services whose checkout moves without needing a restart). |
| `TARMAC_SELF_LABEL` | `com.<current username>.tarmac` | The live smoke check looks for the derived service label. This variable is used by `npm run smoke`. |

## Scheduled-job integration

Tarmac can read an append-only JSONL jobs log. Each line has this contract:

```text
{"ts": ISO-8601 UTC, "job": string, "exit": int, "duration": seconds, "output": string}
```

Output longer than 16,000 characters keeps its first and last 8,000 with an elision marker between them.

Runs are keyed by the `<job-name>` argument passed to `run-job`; `run-dir` uses each script's filename. Reference implementations and rotation guidance are in [`contrib/`](contrib/README.md).

## Development

```bash
npm test
npm run typecheck
npm run smoke
```

`npm run smoke` checks a running service, so start tarmac or load its launchd job first.

## License

MIT. See [LICENSE](LICENSE).
