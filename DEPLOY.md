# Deploy — Tarmac

Standalone launchd service + CLI on port 9111 (`http://localhost:9111`).

All blocks below assume the job label in `LABEL` (adjust if yours differs):

```bash
LABEL="com.$(id -un).tarmac"
```

Two cases:

- Code-only change: restart the loaded job with `kickstart -k`
- Plist or launchd env change: unload + reload with `bootout` and `bootstrap`

## Pre-checks

```bash
# Working tree clean
test -z "$(git status --porcelain)" || { echo "FAIL: uncommitted changes"; exit 1; }

# On main and up to date with remote
test "$(git rev-parse --abbrev-ref HEAD)" = "main" || { echo "FAIL: not on main"; exit 1; }
git fetch --quiet origin
test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" || { echo "FAIL: not synced with origin/main"; exit 1; }

# Runtime dependency installed
test -x node_modules/.bin/tsx || { echo "FAIL: tsx missing — run npm install"; exit 1; }

# Logs directory exists
test -d "$HOME/Library/Logs/service-hub/tarmac" || { echo "FAIL: ~/Library/Logs/service-hub/tarmac missing"; exit 1; }

# Installed plist exists
test -e "$HOME/Library/LaunchAgents/$LABEL.plist" || { echo "FAIL: LaunchAgents plist missing"; exit 1; }

# Plist syntax valid
plutil -lint "$HOME/Library/LaunchAgents/$LABEL.plist" >/dev/null || { echo "FAIL: invalid plist"; exit 1; }
```

## Code-Only Restart

Use this when only app code changed.

```bash
launchctl kickstart -k "gui/$(id -u)/$LABEL"
```

## Launchd Reload

Use this when `~/Library/LaunchAgents/$LABEL.plist` changed.

```bash
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
for i in 1 2 3 4 5; do
  launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$LABEL.plist" && break
  sleep 1
done
```

## Post-checks

```bash
# App smoke test
npm run smoke || { echo "FAIL: smoke check failed"; exit 1; }
echo "PASS: smoke check ok"

# Launchd knows about the job
launchctl list "$LABEL" 2>/dev/null | grep -q '"PID"' || { echo "FAIL: process not running"; exit 1; }
echo "PASS: process running"
```

## Rollback

These steps apply only when a deliberate deploy introduced the problem. If Tarmac is broken without a deploy event, diagnose the live launchd job, port ownership, or inventory/runtime state instead of treating it as a rollback case.

```bash
# Revert the bad deploy commit on main
git revert --no-edit HEAD

# If the reverted commit only changed app code:
launchctl kickstart -k "gui/$(id -u)/$LABEL"

# If the reverted commit changed the plist:
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
for i in 1 2 3 4 5; do
  launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$LABEL.plist" && break
  sleep 1
done

npm run smoke
```
