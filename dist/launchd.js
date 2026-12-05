// launchd.ts — Launchd agent inventory, calendar, and controls
// Standalone service (port 9111)
import { Hono } from "hono";
import { execFileSync } from "child_process";
import { readFileSync, readdirSync, existsSync, statSync } from "fs";
import { homedir, userInfo } from "os";
import { join, basename } from "path";
const HOME = homedir();
const AGENTS_DIR = join(HOME, "Library/LaunchAgents");
const configuredPrefixes = (process.env.TARMAC_LABEL_PREFIXES || "")
    .split(",")
    .map((prefix) => prefix.trim())
    .filter(Boolean)
    .map((prefix) => (prefix.endsWith(".") ? prefix : prefix + "."));
const OWN_PREFIXES = configuredPrefixes.length > 0
    ? configuredPrefixes
    : [`com.${userInfo().username}.`];
const JOBS_LOG_PATH = process.env.TARMAC_JOBS_LOG || join(HOME, "launchd-jobs/logs/jobs.jsonl");
const REGISTRY_PATH = process.env.TARMAC_REGISTRY || join(HOME, ".config/service-hub/registry.json");
const EXPECTED_NODE = process.env.TARMAC_EXPECTED_NODE || null;
// Labels whose stale-code check is skipped (comma-separated): services whose
// checkout moves without needing a restart.
const SKIP_STALE_CHECK = new Set((process.env.TARMAC_SKIP_STALE_CHECK || "").split(",").map((s) => s.trim()).filter(Boolean));
// Labels expected to listen on ports outside the registry (comma-separated).
const KNOWN_LISTENERS = new Set((process.env.TARMAC_KNOWN_LISTENERS || "").split(",").map((s) => s.trim()).filter(Boolean));
const PORT = process.env.PORT || "9111";
const ASSET_DIR = existsSync(join(import.meta.dirname, "launchd.html"))
    ? import.meta.dirname
    : join(import.meta.dirname, "..");
const HTML_PATH = join(ASSET_DIR, "launchd.html");
const MOBILE_HTML_PATH = join(ASSET_DIR, "mobile.html");
const SHARED_ASSETS = {
    "/shared.js": "application/javascript; charset=utf-8",
    "/shared.css": "text/css; charset=utf-8",
};
const UID = execFileSync("id", ["-u"], { encoding: "utf-8" }).trim();
// --- Plist parsing ---
// Parsed plists by path, valid while mtime+size match. Inventory plus audit
// would otherwise run plutil several times per plist. Failures aren't cached,
// so a plutil timeout doesn't hide a job until its file changes.
const plistCache = new Map();
function parsePlist(path) {
    let key;
    try {
        const st = statSync(path);
        key = `${st.mtimeMs}:${st.size}`;
    }
    catch {
        plistCache.delete(path);
        return null;
    }
    const hit = plistCache.get(path);
    if (hit?.key === key)
        return hit.value;
    const value = runPlutil(path);
    if (value)
        plistCache.set(path, { key, value });
    else
        plistCache.delete(path);
    return value;
}
function runPlutil(path) {
    try {
        const json = execFileSync("plutil", ["-convert", "json", "-o", "-", path], {
            encoding: "utf-8",
            timeout: 5000,
        });
        return JSON.parse(json);
    }
    catch {
        return null;
    }
}
// --- Runtime state ---
function getLaunchctlList() {
    const map = new Map();
    try {
        const output = execFileSync("launchctl", ["list"], { encoding: "utf-8", timeout: 5000 });
        for (const line of output.split("\n").slice(1)) {
            const parts = line.split("\t");
            if (parts.length < 3)
                continue;
            const [pidStr, statusStr, label] = parts;
            map.set(label, {
                pid: pidStr === "-" ? null : parseInt(pidStr, 10),
                status: parseInt(statusStr, 10),
            });
        }
    }
    catch { }
    return map;
}
// --- Registry cross-reference ---
function readRegistryPorts() {
    const map = new Map();
    try {
        const raw = readFileSync(REGISTRY_PATH, "utf-8");
        const reg = JSON.parse(raw);
        if (reg.services && typeof reg.services === "object" && !Array.isArray(reg.services)) {
            for (const [key, svc] of Object.entries(reg.services)) {
                const s = svc;
                if (s.port)
                    map.set(s.port, { port: s.port, name: s.name, key, url: s.url });
            }
        }
    }
    catch { }
    return map;
}
// --- Classification ---
export function classifyGroup(label, prefixes = OWN_PREFIXES) {
    if (prefixes.some((prefix) => label.startsWith(prefix + "cron.")))
        return "cron";
    if (prefixes.some((prefix) => label.startsWith(prefix)))
        return "services";
    return "third-party";
}
export function classifyHealth(loaded, pid, lastExitStatus) {
    if (!loaded)
        return "not-loaded";
    if (pid !== null && pid > 0)
        return "running";
    if (lastExitStatus !== null && lastExitStatus !== 0)
        return "failed";
    return "loaded-idle";
}
export function formatSchedule(plist) {
    if (plist.StartCalendarInterval) {
        const intervals = Array.isArray(plist.StartCalendarInterval)
            ? plist.StartCalendarInterval
            : [plist.StartCalendarInterval];
        const parts = intervals.map((i) => {
            const bits = [];
            if (i.Month !== undefined) {
                const months = [
                    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
                    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
                ];
                bits.push(months[i.Month - 1] ?? `M${i.Month}`);
            }
            if (i.Day !== undefined) {
                bits.push(i.Month !== undefined ? String(i.Day) : `day ${i.Day}`);
            }
            if (i.Weekday !== undefined) {
                const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
                bits.push(days[i.Weekday] ?? `day${i.Weekday}`);
            }
            const h = i.Hour !== undefined ? String(i.Hour).padStart(2, "0") : "*";
            const m = String(i.Minute ?? 0).padStart(2, "0");
            bits.push(`${h}:${m}`);
            return bits.join(" ");
        });
        return { type: "calendar", label: parts.join(", ") };
    }
    if (plist.StartInterval) {
        const s = plist.StartInterval;
        if (s >= 86400)
            return { type: "interval", label: `every ${Math.round(s / 86400)}d` };
        if (s >= 3600)
            return { type: "interval", label: `every ${Math.round(s / 3600)}h` };
        if (s >= 60)
            return { type: "interval", label: `every ${Math.round(s / 60)}m` };
        return { type: "interval", label: `every ${s}s` };
    }
    if (plist.WatchPaths)
        return { type: "watch", label: "file watch" };
    if (plist.KeepAlive || plist.RunAtLoad)
        return { type: "persistent", label: "persistent" };
    return { type: "demand", label: "on demand" };
}
export function extractPort(plist) {
    const env = plist.EnvironmentVariables ?? {};
    for (const [key, val] of Object.entries(env)) {
        if ((key === "PORT" || key.endsWith("_PORT")) && typeof val === "string") {
            const n = parseInt(val, 10);
            if (!isNaN(n) && n > 0)
                return n;
        }
    }
    return null;
}
// --- Jobs log (per-script results from run-job) ---
// Latest run (exit + ts) per job-name from jobs.jsonl, keyed on run-job's
// <job-name> (entry.job). Feeds both the cron failure badge and last-run time.
// Reads the full file: rotate-jobs-log.sh (weekly) bounds jobs.jsonl to ~45
// days, so the full read stays cheap while every job that ran within retention
// — daily, weekly, monthly — keeps its most recent run in view. A fixed tail
// window would silently drop anything slower than the window's span.
function getLatestScriptExits() {
    const map = new Map();
    const log = readJobsJsonlFile();
    if (!("entries" in log))
        return map;
    for (const entry of log.entries) {
        if (entry.exit !== null)
            map.set(entry.job, { exit: entry.exit, ts: entry.ts });
    }
    return map;
}
// Job-names a plist's runs are logged under in jobs.jsonl. run-job keys each
// run on its <job-name> argument (args[1]), NOT the command/script path — so for
// an interpreter-invoked job (`run-job icloud-inbox-sweep python3 sweep.py`) the
// key is "icloud-inbox-sweep", never "python3". run-dir wraps each file in its
// directory with run-job using the filename as the job-name, so its keys are the
// directory's filenames.
// The files run-dir executes: regular, executable, not a dotfile, not .txt.
// Shared by the job-log and script readers so they list exactly what runs.
export function isRunDirScript(dir, f) {
    if (f.startsWith(".") || f.endsWith(".txt"))
        return false;
    try {
        const s = statSync(join(dir, f));
        return s.isFile() && (s.mode & 0o111) !== 0;
    }
    catch {
        return false;
    }
}
// A scheduled job counts as recently run when jobs.jsonl has a run in the last
// 24h under one of its exact job names: the run-job/run-dir names from its
// arguments, or the label's last segment. Exact match: a substring test let
// "sweep" hide a stale "inbox-sweep".
export function ranRecently(j, recentJobs) {
    const shortName = j.label.includes(".") ? j.label.slice(j.label.lastIndexOf(".") + 1) : j.label;
    const names = [shortName, ...getJobLogNames({ ProgramArguments: j.programArgs, Program: j.program })];
    return names.some((n) => recentJobs.has(n));
}
export function getJobLogNames(plist) {
    const args = plist.ProgramArguments ?? [];
    const program = args[0] ?? plist.Program ?? "";
    if (program.endsWith("/run-dir") && args[1]) {
        try {
            return readdirSync(args[1]).filter((f) => isRunDirScript(args[1], f));
        }
        catch { }
    }
    else if (program.endsWith("/run-job") && args.length >= 3) {
        return [args[1]];
    }
    return [];
}
// --- Stale code detection (cached, refreshes hourly) ---
let codeAgeCache = new Map();
let codeAgeCacheTime = 0;
const CODE_AGE_TTL = 3600_000; // 1 hour
// Returns hours behind (commit newer than process), or null if up-to-date/unknown
function getCodeAgeBehind(label, pid, workDir, group) {
    if (group === "third-party" || group === "cron")
        return null;
    if (!pid || !workDir)
        return null;
    const now = Date.now();
    if (now - codeAgeCacheTime < CODE_AGE_TTL && codeAgeCache.has(label)) {
        return codeAgeCache.get(label);
    }
    if (now - codeAgeCacheTime >= CODE_AGE_TTL) {
        codeAgeCache = new Map();
        codeAgeCacheTime = now;
    }
    const procStart = getProcessStartTime(pid);
    const commitTime = getLatestCommitTime(workDir);
    let hoursBehind = null;
    if (procStart && commitTime && commitTime > procStart) {
        hoursBehind = Math.floor((commitTime.getTime() - procStart.getTime()) / 3600_000);
    }
    codeAgeCache.set(label, hoursBehind);
    return hoursBehind;
}
function getProcessStartTime(pid) {
    try {
        const raw = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf-8", timeout: 3000 }).trim();
        if (!raw)
            return null;
        return new Date(raw);
    }
    catch {
        return null;
    }
}
function getLatestCommitTime(workDir) {
    try {
        const raw = execFileSync("git", ["-C", workDir, "log", "-1", "--format=%cI"], {
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 3000,
        }).trim();
        if (!raw)
            return null;
        return new Date(raw);
    }
    catch {
        return null;
    }
}
// --- Inventory ---
function getInventory() {
    const runtimeState = getLaunchctlList();
    const registry = readRegistryPorts();
    const scriptExits = getLatestScriptExits();
    const jobs = [];
    let files;
    try {
        files = readdirSync(AGENTS_DIR).filter((f) => f.endsWith(".plist"));
    }
    catch {
        return {
            jobs: [],
            home: HOME,
            prefixes: OWN_PREFIXES,
            stats: { total: 0, loaded: 0, running: 0, scheduled: 0, thirdParty: 0 },
        };
    }
    for (const file of files) {
        const plistPath = join(AGENTS_DIR, file);
        const plist = parsePlist(plistPath);
        if (!plist)
            continue;
        const label = plist.Label ?? basename(file, ".plist");
        const runtime = runtimeState.get(label);
        const loaded = runtime !== undefined;
        const pid = runtime?.pid ?? null;
        const lastExitStatus = loaded ? (runtime?.status ?? null) : null;
        const group = classifyGroup(label);
        const health = classifyHealth(loaded, pid, lastExitStatus);
        const schedule = formatSchedule(plist);
        const port = extractPort(plist);
        const regEntry = port ? registry.get(port) : null;
        // Last run time. For run-job/run-dir crons, prefer the jobs.jsonl record:
        // run-job writes stdout only on failure, so a job that succeeds every night
        // leaves its StandardOutPath 0-byte with an mtime frozen at the first run
        // (the icloud-inbox-sweep "last run 06-21" bug). Fall back to log-file mtime
        // when jobs.jsonl has no entry for the job at all — one that has never
        // logged, a direct/other job, or runs older than the 45-day rotation window;
        // for run-dir launchd touches the wrapper's log each run, so its mtime is
        // still a valid signal. (getLatestScriptExits reads the full bounded file,
        // so slow-cadence jobs within retention no longer fall through here.)
        const logJobNames = getJobLogNames(plist);
        let lastRunTime = null;
        for (const name of logJobNames) {
            const entry = scriptExits.get(name);
            if (entry && (lastRunTime === null || entry.ts > lastRunTime)) {
                lastRunTime = entry.ts;
            }
        }
        if (lastRunTime === null) {
            const logFile = plist.StandardOutPath ?? plist.StandardErrorPath ?? null;
            if (logFile && existsSync(logFile)) {
                try {
                    lastRunTime = statSync(logFile).mtime.toISOString();
                }
                catch { }
            }
        }
        const progArgs = plist.ProgramArguments ?? [];
        const program = plist.Program ?? progArgs[0] ?? "";
        jobs.push({
            label,
            plistPath,
            program,
            programArgs: progArgs,
            workingDir: plist.WorkingDirectory ?? null,
            keepAlive: typeof plist.KeepAlive === "boolean" ? plist.KeepAlive : !!plist.KeepAlive,
            runAtLoad: !!plist.RunAtLoad,
            startCalendarInterval: plist.StartCalendarInterval
                ? Array.isArray(plist.StartCalendarInterval)
                    ? plist.StartCalendarInterval
                    : [plist.StartCalendarInterval]
                : null,
            startInterval: plist.StartInterval ?? null,
            watchPaths: plist.WatchPaths ?? null,
            stdoutPath: plist.StandardOutPath ?? null,
            stderrPath: plist.StandardErrorPath ?? null,
            loaded,
            pid,
            lastExitStatus,
            group,
            health,
            scheduleType: schedule.type,
            scheduleLabel: schedule.label,
            registryMatch: regEntry ? { ...regEntry, url: regEntry.url || `http://localhost:${regEntry.port}/` } : null,
            lastRunTime,
            codeHoursBehind: SKIP_STALE_CHECK.has(label)
                ? null
                : getCodeAgeBehind(label, pid, plist.WorkingDirectory ?? null, group),
            scriptHealth: (() => {
                if (group !== "cron")
                    return null;
                const scripts = logJobNames;
                if (scripts.length === 0)
                    return null;
                const failedNames = scripts.filter((s) => {
                    const entry = scriptExits.get(s);
                    return entry && entry.exit !== 0;
                });
                return { total: scripts.length, failed: failedNames.length, failedNames };
            })(),
        });
    }
    const groupOrder = { services: 0, cron: 1, "third-party": 2 };
    const healthOrder = {
        running: 0,
        "loaded-idle": 1,
        failed: 2,
        "not-loaded": 3,
    };
    jobs.sort((a, b) => {
        const g = groupOrder[a.group] - groupOrder[b.group];
        if (g !== 0)
            return g;
        const h = healthOrder[a.health] - healthOrder[b.health];
        if (h !== 0)
            return h;
        return a.label.localeCompare(b.label);
    });
    return {
        jobs,
        home: HOME,
        prefixes: OWN_PREFIXES,
        stats: {
            total: jobs.length,
            loaded: jobs.filter((j) => j.loaded).length,
            running: jobs.filter((j) => j.health === "running").length,
            scheduled: jobs.filter((j) => j.scheduleType === "calendar" || j.scheduleType === "interval").length,
            thirdParty: jobs.filter((j) => j.group === "third-party").length,
        },
    };
}
// --- Audit ---
// Rotation ceiling: an external rotation job is expected to bound the jobs
// log by age. An oldest entry past this age means rotation has stalled. 60 days
// covers the reference 45-day retention plus a weekly rotation cadence.
const ROTATION_MAX_AGE_DAYS = 60;
/** Parse jobs.jsonl lines; skips garbage/partial final line (fromjson-equivalent). */
export function parseJobsJsonl(text) {
    const entries = [];
    // Don't trim the whole file — a trailing incomplete line should be skipped
    // individually, not glue the previous line's content.
    const lines = text.split("\n");
    for (const line of lines) {
        if (!line.trim())
            continue;
        try {
            const entry = JSON.parse(line);
            if (typeof entry?.job === "string") {
                entries.push({
                    job: entry.job,
                    exit: entry.exit === undefined || entry.exit === null ? null : Number(entry.exit),
                    ts: typeof entry.ts === "string" ? entry.ts : "",
                    duration: typeof entry.duration === "number" ? entry.duration : null,
                    output: typeof entry.output === "string" ? entry.output : "",
                });
            }
        }
        catch {
            // partial/garbage line — tolerate
        }
    }
    return entries;
}
// The parsed jobs log, valid while mtime+size match. Inventory, audit and the
// Runs tab share one parse of a ~10 MB file. Callers must not mutate entries.
let jobsLogCache = null;
function readJobsJsonlFile() {
    if (!existsSync(JOBS_LOG_PATH)) {
        return { ok: true, missing: true };
    }
    try {
        const st = statSync(JOBS_LOG_PATH);
        const key = `${st.mtimeMs}:${st.size}`;
        if (jobsLogCache?.key !== key) {
            jobsLogCache = { key, entries: parseJobsJsonl(readFileSync(JOBS_LOG_PATH, "utf-8")) };
        }
        return { ok: true, entries: jobsLogCache.entries };
    }
    catch (err) {
        return { ok: false, error: err?.message || "unreadable" };
    }
}
/** `lsof -Fpn` output → each listening pid and address ("127.0.0.1:8790", "*:9110"). */
export function parseLsofListeners(out) {
    const rows = [];
    let pid = 0;
    for (const line of out.split("\n")) {
        if (line.startsWith("p"))
            pid = parseInt(line.slice(1), 10);
        else if (line.startsWith("n") && pid)
            rows.push({ pid, addr: line.slice(1) });
    }
    return rows;
}
/** Jobs listening on TCP ports the registry doesn't list. A listener belongs to
 *  the job whose pid is it or an ancestor (wrapper scripts). A job holding any
 *  registered port is skipped, as are known labels. */
export function unregisteredListeners(jobs, listeners, parents, registryPorts, known) {
    const labelByPid = new Map();
    for (const j of jobs)
        if (j.pid)
            labelByPid.set(j.pid, j.label);
    const held = new Map();
    for (const l of listeners) {
        let p = l.pid;
        const seen = new Set();
        while (p && p > 1 && !labelByPid.has(p) && !seen.has(p)) {
            seen.add(p);
            p = parents.get(p);
        }
        const label = p ? labelByPid.get(p) : undefined;
        if (!label)
            continue;
        const addrs = held.get(label) ?? [];
        if (!addrs.includes(l.addr))
            addrs.push(l.addr);
        held.set(label, addrs);
    }
    const portOf = (addr) => Number(addr.slice(addr.lastIndexOf(":") + 1));
    return [...held]
        .filter(([label, addrs]) => !known.has(label) && !addrs.some((a) => registryPorts.has(portOf(a))))
        .map(([label, addrs]) => ({ label, addrs }));
}
/** Whole days since the oldest parseable entry, or null when no entry has a usable ts. */
export function oldestEntryAgeDays(entries, nowEpoch) {
    let oldest = null;
    for (const e of entries) {
        const ep = parseTsEpoch(e.ts);
        if (ep !== null && (oldest === null || ep < oldest))
            oldest = ep;
    }
    return oldest === null ? null : Math.floor((nowEpoch - oldest) / 86400);
}
/** ISO ts → epoch seconds; tolerates fractional seconds like bash sub("\\.[0-9]+Z$";"Z"). */
export function parseTsEpoch(ts) {
    if (!ts)
        return null;
    const normalized = ts.replace(/\.\d+Z$/, "Z");
    const ms = Date.parse(normalized);
    return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}
/**
 * Sustained failures: 3+ consecutive non-zero exits from the newest completed
 * run backward. count/since cover the full consecutive failing streak (not a
 * fixed 5-run window).
 */
export function computeSustainedFailures(entries) {
    const byJob = new Map();
    for (const e of entries) {
        if (e.exit === null || Number.isNaN(e.exit))
            continue;
        const list = byJob.get(e.job) ?? [];
        list.push(e);
        byJob.set(e.job, list);
    }
    const out = [];
    for (const [job, runs] of byJob) {
        // File order is chronological; reverse → newest first (matches bash).
        const completed = [...runs].reverse();
        if (completed.length < 3)
            continue;
        if (!(completed[0].exit !== 0 && completed[1].exit !== 0 && completed[2].exit !== 0)) {
            continue;
        }
        const streak = [];
        for (const r of completed) {
            if (r.exit !== 0)
                streak.push(r);
            else
                break;
        }
        out.push({
            job,
            count: streak.length,
            lastExit: completed[0].exit,
            // bash: ($s.streak | last | .ts) — last of newest-first streak = oldest failure
            since: streak[streak.length - 1]?.ts ?? "",
        });
    }
    // Stable-ish order: by job name
    out.sort((a, b) => a.job.localeCompare(b.job));
    return out;
}
function progBasename(prog) {
    if (!prog)
        return "";
    const i = prog.lastIndexOf("/");
    return i >= 0 ? prog.slice(i + 1) : prog;
}
/** Resolve run-job/run-dir target path from ProgramArguments (interpreter-aware for run-job). */
export function resolveWrapperTarget(args) {
    const prog = args[0] ?? "";
    const base = progBasename(prog);
    if (base === "run-job") {
        const cmd = args.slice(2);
        if (cmd.length === 0)
            return null;
        return resolveRunJobScript(cmd);
    }
    if (base === "run-dir") {
        return args[1] ?? null;
    }
    return null;
}
// ok:true means lsof ran for this pid (exe is the node path, or null if none).
// ok:false means lsof didn't complete (missing binary, timeout, vanished pid).
// The caller distinguishes a benign per-pid miss from a systemic lsof failure.
function getNodeExeForPid(pid) {
    try {
        // Absolute path: the launchd service's PATH lacks /usr/sbin, so bare "lsof"
        // is ENOENT in-service (worked in the old bash CLI only because it ran in a
        // login shell). -a ANDs the selectors: lsof ORs -p and -d by default, so
        // without it this dumps every process's txt fds instead of just this pid's.
        const out = execFileSync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt"], {
            encoding: "utf-8",
            timeout: 5000,
            maxBuffer: 4 * 1024 * 1024,
        });
        let exe = "";
        for (const line of out.split("\n")) {
            const parts = line.trim().split(/\s+/);
            const last = parts[parts.length - 1] ?? "";
            if (/\/node$/.test(last))
                exe = last;
        }
        return { ok: true, exe: exe || null };
    }
    catch {
        return { ok: false, exe: null };
    }
}
function issue(severity, category, label, issueText, detail = "") {
    return { severity, category, label, issue: issueText, detail };
}
/**
 * Server-side audit — single source of truth for `tarmac audit` / GET /api/audit.
 * Ports every check from the former bash cmd_audit; incomplete checks are named
 * rather than silently dropped.
 */
export function runAudit() {
    const incomplete = [];
    const issues = [];
    const now = new Date();
    const nowEpoch = Math.floor(now.getTime() / 1000);
    const inventory = getInventory();
    const { jobs, stats } = inventory;
    // --- FAILED ---
    for (const j of jobs) {
        if (j.health !== "failed")
            continue;
        const lastRun = j.lastRunTime ? j.lastRunTime.split("T")[0] : "never";
        const exitCode = j.lastExitStatus ?? "?";
        issues.push(issue("error", "failed", j.label, "failed", `exit ${exitCode}, last run: ${lastRun}`));
    }
    // --- jobs.jsonl (shared by stale suppression, sustained failures, rotation) ---
    const jobsLog = readJobsJsonlFile();
    let jobsEntries = [];
    let jobsLogReadable = false;
    let jobsLogMissing = false;
    if (!jobsLog.ok) {
        incomplete.push("stale");
        incomplete.push("sustained-failures");
        incomplete.push("rotation-health");
    }
    else if ("missing" in jobsLog && jobsLog.missing) {
        jobsLogMissing = true;
    }
    else if ("entries" in jobsLog) {
        jobsLogReadable = true;
        jobsEntries = jobsLog.entries;
    }
    // --- STALE interval crons ---
    // Cross-reference jobs.jsonl (last 24h) to suppress false positives from
    // frozen StandardOutPath mtimes on successful run-job crons.
    if (jobsLog.ok) {
        const recentJobs = new Set();
        if (jobsLogReadable) {
            for (const e of jobsEntries) {
                const ep = parseTsEpoch(e.ts);
                if (ep !== null && ep > nowEpoch - 86400)
                    recentJobs.add(e.job);
            }
        }
        for (const j of jobs) {
            if (j.startInterval == null || j.lastRunTime == null)
                continue;
            const lastEp = parseTsEpoch(j.lastRunTime);
            if (lastEp === null)
                continue;
            const ageH = Math.floor((nowEpoch - lastEp) / 3600);
            const thresholdH = (j.startInterval * 2) / 3600;
            if (!(ageH > thresholdH))
                continue;
            if (ranRecently(j, recentJobs))
                continue;
            const intervalLabel = `${Math.floor(j.startInterval / 60)}m interval`;
            issues.push(issue("warning", "stale", j.label, "stale", `last ran ${ageH}h ago (${intervalLabel})`));
        }
    }
    // --- STALE CODE (at least an hour behind; under an hour is a deploy in flight) ---
    for (const j of jobs) {
        if (j.codeHoursBehind == null || j.codeHoursBehind < 1)
            continue;
        issues.push(issue("warning", "stale-code", j.label, "stale code", `${j.codeHoursBehind}h behind`));
    }
    // --- IDLE keepAlive ---
    for (const j of jobs) {
        if (j.group !== "services" || !j.keepAlive || j.health !== "loaded-idle")
            continue;
        const exitCode = j.lastExitStatus ?? "?";
        issues.push(issue("warning", "idle", j.label, "idle keepAlive", `exit ${exitCode}`));
    }
    // --- UNREGISTERED LISTENERS (any label: a job serving a port nobody registered) ---
    if (existsSync(REGISTRY_PATH)) {
        try {
            const lsofOut = execFileSync("/usr/sbin/lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"], {
                encoding: "utf-8",
                timeout: 5000,
            });
            const psOut = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf-8", timeout: 3000 });
            const parents = new Map();
            for (const line of psOut.split("\n")) {
                const [pid, ppid] = line.trim().split(/\s+/).map(Number);
                if (pid)
                    parents.set(pid, ppid);
            }
            const found = unregisteredListeners(jobs, parseLsofListeners(lsofOut), parents, new Set(readRegistryPorts().keys()), KNOWN_LISTENERS);
            for (const { label, addrs } of found) {
                issues.push(issue("info", "unregistered-listener", label, "unregistered listener", `listening on ${addrs.join(", ")}`));
            }
        }
        catch {
            incomplete.push("unregistered-listener");
        }
    }
    // --- NO LOG PATH ---
    for (const j of jobs) {
        if (j.group === "third-party" || !j.loaded || j.stdoutPath !== null)
            continue;
        issues.push(issue("info", "no-log-path", j.label, "no log path", ""));
    }
    // --- DANGLING (program / run-job|run-dir target missing) ---
    // Scan own plists directly (same as bash), not just inventory rows.
    try {
        // Sort to match bash glob expansion order (alphabetical).
        const allPlists = readdirSync(AGENTS_DIR)
            .filter((f) => f.endsWith(".plist"))
            .sort();
        for (const file of allPlists) {
            const plistPath = join(AGENTS_DIR, file);
            const plist = parsePlist(plistPath);
            if (!plist)
                continue;
            // bash fallback was `basename "$plist"` — keep the .plist for exact parity.
            const plabel = plist.Label ?? basename(file);
            // Ownership keys on the Label (filename as fallback) — inventory
            // classifies from Label, and a plist's filename can differ from it.
            if (!OWN_PREFIXES.some((prefix) => plabel.startsWith(prefix)))
                continue;
            const args = plist.ProgramArguments ?? [];
            const prog = args.length > 0 ? args[0] : (plist.Program ?? "");
            if (prog && prog !== "null" && !existsSync(prog)) {
                issues.push(issue("warning", "dangling", plabel, "program missing", `program not found: ${prog}`));
            }
            const base = progBasename(prog);
            if (base === "run-job" || base === "run-dir") {
                const target = resolveWrapperTarget(args);
                if (target && target !== "null" && !existsSync(target)) {
                    issues.push(issue("warning", "dangling", plabel, "target missing", `target not found: ${target}`));
                }
            }
        }
    }
    catch {
        incomplete.push("dangling");
    }
    // --- ORPHANED PLISTS (own prefix present but not loaded) ---
    try {
        const loadedLabels = new Set(jobs.filter((j) => j.loaded).map((j) => j.label));
        const allPlists = readdirSync(AGENTS_DIR)
            .filter((f) => f.endsWith(".plist"))
            .sort();
        for (const file of allPlists) {
            const plist = parsePlist(join(AGENTS_DIR, file));
            if (!plist)
                continue;
            const plabel = plist.Label ?? "";
            if (!plabel)
                continue;
            if (!OWN_PREFIXES.some((prefix) => plabel.startsWith(prefix)))
                continue;
            if (!loadedLabels.has(plabel)) {
                issues.push(issue("warning", "orphaned", plabel, "orphaned plist", "plist exists but not loaded"));
            }
        }
    }
    catch {
        incomplete.push("orphaned");
    }
    // --- SUSTAINED FAILURES ---
    if (jobsLog.ok && jobsLogReadable) {
        for (const f of computeSustainedFailures(jobsEntries)) {
            issues.push(issue("error", "sustained-failures", f.job, "sustained failures", `${f.count} failures, exit ${f.lastExit}, since ${f.since}`));
        }
    }
    // --- NODE VERSION DRIFT ---
    if (EXPECTED_NODE !== null) {
        // Count lsof successes vs failures. A single failure is a benign race (the pid
        // vanished between listing and lsof); but if there were pids to check and lsof
        // completed for NONE of them, it's systemically broken (missing/hung) and the
        // check couldn't run — mark incomplete rather than silently reporting clean.
        let nodeChecked = 0;
        let nodeFailed = 0;
        for (const j of jobs) {
            if (j.pid == null || j.group === "third-party")
                continue;
            const res = getNodeExeForPid(j.pid);
            if (!res.ok) {
                nodeFailed++;
                continue;
            }
            nodeChecked++;
            const exe = res.exe;
            if (!exe)
                continue; // not a node process — skip (bash does the same)
            if (exe.includes(EXPECTED_NODE))
                continue;
            issues.push(issue("warning", "node-version-drift", j.label, "node version drift", `running ${exe} (expected ${EXPECTED_NODE})`));
        }
        if (nodeFailed > 0 && nodeChecked === 0)
            incomplete.push("node-version-drift");
    }
    // --- ROTATION HEALTH ---
    if (jobsLog.ok && !jobsLogMissing && jobsLogReadable) {
        const ageDays = oldestEntryAgeDays(jobsEntries, nowEpoch);
        if (ageDays !== null && ageDays > ROTATION_MAX_AGE_DAYS) {
            issues.push(issue("warning", "rotation-health", "jobs.jsonl", "rotation stalled", `oldest entry is ${ageDays} days old (ceiling ${ROTATION_MAX_AGE_DAYS} days) — log rotation may have stalled`));
        }
    }
    // Dedupe incomplete names while preserving order
    const incompleteUnique = [...new Set(incomplete)];
    return {
        timestamp: now.toISOString(),
        summary: {
            total: stats.total,
            running: stats.running,
            failed: jobs.filter((j) => j.health === "failed").length,
            idle: jobs.filter((j) => j.health === "loaded-idle").length,
            loaded: stats.loaded,
            scheduled: stats.scheduled,
        },
        issues,
        incomplete: incompleteUnique,
    };
}
// --- Log tailing ---
function tailLog(path, lines) {
    if (!path || !existsSync(path))
        return "";
    try {
        return execFileSync("tail", ["-n", String(lines), path], {
            encoding: "utf-8",
            timeout: 5000,
        });
    }
    catch {
        return "";
    }
}
export function findPlistPath(label) {
    try {
        for (const file of readdirSync(AGENTS_DIR).filter((f) => f.endsWith(".plist"))) {
            const p = parsePlist(join(AGENTS_DIR, file));
            if (p?.Label === label)
                return join(AGENTS_DIR, file);
        }
    }
    catch { }
    return null;
}
// --- Script reading ---
function readScriptFile(path) {
    try {
        const stat = statSync(path);
        if (stat.size > 50000)
            return `(file too large: ${stat.size} bytes)`;
        return readFileSync(path, "utf-8");
    }
    catch {
        return "(cannot read)";
    }
}
// Interpreter basenames that may front a run-job command, with the real script
// in a later argument (`run-job <name> python3 sweep.py` → script is sweep.py).
const INTERPRETERS = new Set([
    "python", "python2", "python3", "node", "deno", "bun", "ruby", "perl",
    "bash", "sh", "zsh", "env", "php", "Rscript", "osascript", "tsx", "ts-node",
]);
// Pick the script to display from a run-job command (args[2..]): the first
// argument that isn't an interpreter or a flag. Falls back to the first argument
// (e.g. a directly-invoked binary). So `python3 sweep.py --execute` → sweep.py,
// while `backup.sh --full` → backup.sh.
export function resolveRunJobScript(cmd) {
    for (const a of cmd) {
        if (a.startsWith("-"))
            continue;
        if (INTERPRETERS.has(basename(a)))
            continue;
        return a;
    }
    return cmd[0];
}
function readScriptDir(dir) {
    try {
        return readdirSync(dir)
            .filter((f) => isRunDirScript(dir, f))
            .sort()
            .map((f) => {
            const p = join(dir, f);
            return { name: f, path: p, content: readScriptFile(p) };
        });
    }
    catch {
        return [];
    }
}
// --- Hono routes ---
export function createLaunchdApp() {
    const app = new Hono();
    const allowedOrigins = new Set([
        `http://localhost:${PORT}`,
        `http://127.0.0.1:${PORT}`,
        ...(process.env.TARMAC_ORIGIN || "")
            .split(",")
            .map((origin) => origin.trim())
            .filter(Boolean),
    ]);
    app.use(async (c, next) => {
        if (c.req.method === "POST") {
            const origin = c.req.header("Origin");
            if (origin && !allowedOrigins.has(origin)) {
                return c.json({ error: "forbidden origin" }, 403);
            }
        }
        await next();
    });
    app.get("/", (c) => {
        try {
            const html = readFileSync(HTML_PATH, "utf-8");
            return c.html(html);
        }
        catch {
            return c.text("launchd.html not found", 500);
        }
    });
    for (const [route, type] of Object.entries(SHARED_ASSETS)) {
        app.get(route, (c) => {
            try {
                const body = readFileSync(join(ASSET_DIR, route.slice(1)), "utf-8");
                return c.body(body, 200, { "Content-Type": type, "Cache-Control": "no-cache" });
            }
            catch {
                return c.text(`${route.slice(1)} not found`, 500);
            }
        });
    }
    app.get("/mobile", (c) => {
        try {
            const html = readFileSync(MOBILE_HTML_PATH, "utf-8");
            return c.html(html);
        }
        catch {
            return c.text("mobile.html not found", 500);
        }
    });
    app.get("/api/inventory", (c) => {
        return c.json(getInventory());
    });
    // Static route; kept ahead of the dynamic /api/:label/* group by convention.
    // (No collision today — every :label route is two-segment, so a one-segment
    // /api/audit can't be captured; this is forward-defensive against a future /api/:label.)
    app.get("/api/audit", (c) => {
        return c.json(runAudit());
    });
    app.post("/api/:label/start", (c) => {
        const label = c.req.param("label");
        const plistPath = findPlistPath(label);
        if (!plistPath)
            return c.json({ error: "plist not found" }, 404);
        try {
            execFileSync("launchctl", ["bootstrap", `gui/${UID}`, plistPath], {
                encoding: "utf-8",
                timeout: 10000,
            });
            return c.json({ ok: true, action: "start", label });
        }
        catch (err) {
            // If already loaded but dead, bootout then bootstrap
            const msg = err.stderr?.trim() || err.message || "";
            if (msg.includes("already loaded") || msg.includes("service already loaded")) {
                try {
                    execFileSync("launchctl", ["bootout", `gui/${UID}/${label}`], { encoding: "utf-8", timeout: 10000 });
                    execFileSync("launchctl", ["bootstrap", `gui/${UID}`, plistPath], { encoding: "utf-8", timeout: 10000 });
                    return c.json({ ok: true, action: "start", label, note: "reloaded (was loaded but not running)" });
                }
                catch (retryErr) {
                    return c.json({ error: retryErr.stderr?.trim() || retryErr.message || "reload failed" }, 500);
                }
            }
            return c.json({ error: msg || "failed" }, 500);
        }
    });
    app.post("/api/:label/stop", (c) => {
        const label = c.req.param("label");
        if (!findPlistPath(label))
            return c.json({ error: "plist not found" }, 404);
        try {
            execFileSync("launchctl", ["bootout", `gui/${UID}/${label}`], {
                encoding: "utf-8",
                timeout: 10000,
            });
            return c.json({ ok: true, action: "stop", label });
        }
        catch (err) {
            return c.json({ error: err.stderr?.trim() || err.message || "failed" }, 500);
        }
    });
    app.post("/api/:label/restart", (c) => {
        const label = c.req.param("label");
        if (!findPlistPath(label))
            return c.json({ error: "plist not found" }, 404);
        try {
            execFileSync("launchctl", ["kickstart", "-k", `gui/${UID}/${label}`], {
                encoding: "utf-8",
                timeout: 10000,
            });
            return c.json({ ok: true, action: "restart", label });
        }
        catch (err) {
            return c.json({ error: err.stderr?.trim() || err.message || "failed" }, 500);
        }
    });
    app.post("/api/:label/run", (c) => {
        const label = c.req.param("label");
        if (!findPlistPath(label))
            return c.json({ error: "plist not found" }, 404);
        try {
            execFileSync("launchctl", ["kickstart", `gui/${UID}/${label}`], {
                encoding: "utf-8",
                timeout: 10000,
            });
            return c.json({ ok: true, action: "run", label });
        }
        catch (err) {
            return c.json({ error: err.stderr?.trim() || err.message || "failed" }, 500);
        }
    });
    app.get("/api/:label/script", (c) => {
        const label = c.req.param("label");
        const plistPath = findPlistPath(label);
        if (!plistPath)
            return c.json({ error: "plist not found" }, 404);
        const plist = parsePlist(plistPath);
        if (!plist)
            return c.json({ error: "cannot parse plist" }, 500);
        const args = plist.ProgramArguments ?? [];
        const program = args[0] ?? plist.Program ?? "";
        // run-job <job-name> <command> [args...] — the command may be an interpreter
        // (python3 sweep.py), so resolve the actual script rather than showing args[2]
        // (which would read the python3 binary, not the script).
        if (program.endsWith("/run-job") && args.length >= 3) {
            const cmd = args.slice(2);
            const scriptPath = resolveRunJobScript(cmd);
            return c.json({
                type: "run-job",
                jobName: args[1],
                command: cmd.join(" "),
                scripts: [
                    {
                        name: basename(scriptPath),
                        path: scriptPath,
                        content: readScriptFile(scriptPath),
                    },
                ],
            });
        }
        // run-dir <directory>
        if (program.endsWith("/run-dir") && args.length >= 2) {
            return c.json({
                type: "run-dir",
                directory: args[1],
                scripts: readScriptDir(args[1]),
            });
        }
        // Direct program
        return c.json({
            type: "direct",
            program,
            args: args.slice(1),
        });
    });
    app.get("/api/:label/runs", (c) => {
        const label = c.req.param("label");
        const plistPath = findPlistPath(label);
        if (!plistPath)
            return c.json({ error: "plist not found" }, 404);
        const plist = parsePlist(plistPath);
        if (!plist)
            return c.json({ error: "cannot parse plist" }, 500);
        const args = plist.ProgramArguments ?? [];
        const program = args[0] ?? plist.Program ?? "";
        // Job-names to look for in jobs.jsonl (run-job logs under its <job-name>,
        // run-dir under each script's filename).
        const scriptNames = getJobLogNames(plist);
        // Default: 1 week of runs per script
        const defaultLimit = Math.max(scriptNames.length * 7, 7);
        const limit = Math.min(parseInt(c.req.query("limit") ?? String(defaultLimit), 10), 200);
        if (scriptNames.length === 0) {
            return c.json({ runs: [], scripts: [], type: "none" });
        }
        // Newest runs first from the whole (rotation-bounded) file, so slow-cadence
        // jobs keep their history; output is returned as run-job stored it.
        const runs = [];
        const jobsLog = readJobsJsonlFile();
        const entries = "entries" in jobsLog ? jobsLog.entries : [];
        const scriptSet = new Set(scriptNames);
        for (let i = entries.length - 1; i >= 0 && runs.length < limit; i--) {
            const { ts, job, exit, duration, output } = entries[i];
            if (scriptSet.has(job))
                runs.push({ ts, job, exit, duration, output });
        }
        return c.json({
            runs: runs.reverse(),
            scripts: scriptNames,
            type: program.endsWith("/run-dir") ? "run-dir" : "run-job",
        });
    });
    app.get("/api/:label/log", (c) => {
        const label = c.req.param("label");
        const which = c.req.query("which") ?? "stdout";
        const lines = Math.min(parseInt(c.req.query("lines") ?? "100", 10), 500);
        const plistPath = findPlistPath(label);
        if (!plistPath)
            return c.json({ error: "plist not found" }, 404);
        const plist = parsePlist(plistPath);
        if (!plist)
            return c.json({ error: "cannot parse plist" }, 500);
        const logPath = which === "stderr" ? plist.StandardErrorPath : plist.StandardOutPath;
        if (!logPath)
            return c.json({ log: "", path: null });
        return c.json({ log: tailLog(logPath, lines), path: logPath });
    });
    return app;
}
//# sourceMappingURL=launchd.js.map