import { userInfo } from "os";
import { describe, it, expect } from "vitest";
import {
  classifyGroup,
  classifyHealth,
  formatSchedule,
  extractPort,
  findPlistPath,
  getJobLogNames,
  resolveRunJobScript,
  resolveWrapperTarget,
  parseJobsJsonl,
  oldestEntryAgeDays,
  parseTsEpoch,
  computeSustainedFailures,
  createLaunchdApp,
} from "./launchd.js";

// --- classifyGroup ---

describe("classifyGroup", () => {
  it("classifies cron agents by prefix", () => {
    expect(classifyGroup("com.example.cron.nightly", ["com.example.", "io.demo."])).toBe("cron");
    expect(classifyGroup("com.example.cron.weekly", ["com.example.", "io.demo."])).toBe("cron");
    expect(classifyGroup("com.example.cron.cleanup", ["com.example.", "io.demo."])).toBe("cron");
  });

  it("classifies owned services", () => {
    expect(classifyGroup("com.example.tarmac", ["com.example.", "io.demo."])).toBe("services");
    expect(classifyGroup("com.example.service-hub", ["com.example.", "io.demo."])).toBe("services");
    expect(classifyGroup("com.example.app.server", ["com.example.", "io.demo."])).toBe("services");
  });

  it("classifies secondary configured prefixes as services", () => {
    expect(classifyGroup("io.demo.gateway", ["com.example.", "io.demo."])).toBe("services");
  });

  it("classifies unmatched labels as third-party (no special-case)", () => {
    // com.other doesn't match com.example.* or io.demo.*
    expect(classifyGroup("com.other", ["com.example.", "io.demo."])).toBe("third-party");
  });

  it("classifies Apple and other vendors as third-party", () => {
    expect(classifyGroup("com.apple.Safari", ["com.example.", "io.demo."])).toBe("third-party");
    expect(classifyGroup("com.adobe.GC.Scheduler-1.0", ["com.example.", "io.demo."])).toBe("third-party");
    expect(classifyGroup("org.mozilla.firefox", ["com.example.", "io.demo."])).toBe("third-party");
  });

  it("does not confuse cron-like labels without the dot", () => {
    // com.example.cron-something is NOT cron — requires com.example.cron.
    expect(classifyGroup("com.example.cron-backup", ["com.example.", "io.demo."])).toBe("services");
  });

  // The default-argument path reads OWN_PREFIXES, which is fixed at module
  // import from TARMAC_LABEL_PREFIXES — skip when the env override is set.
  it.skipIf(!!process.env.TARMAC_LABEL_PREFIXES)(
    "derives the default prefix from the current username",
    () => {
      expect(classifyGroup(`com.${userInfo().username}.tarmac`)).toBe("services");
    }
  );
});

// --- classifyHealth ---

describe("classifyHealth", () => {
  it("not-loaded when not in launchctl list", () => {
    expect(classifyHealth(false, null, null)).toBe("not-loaded");
  });

  it("not-loaded beats everything — even with stale pid/exit data", () => {
    expect(classifyHealth(false, 1234, 1)).toBe("not-loaded");
  });

  it("running when loaded with a positive PID", () => {
    expect(classifyHealth(true, 5705, 0)).toBe("running");
    expect(classifyHealth(true, 1, 0)).toBe("running");
  });

  it("running with nonzero exit — PID takes priority", () => {
    // If it has a PID, it's running regardless of last exit status
    expect(classifyHealth(true, 5705, 1)).toBe("running");
  });

  it("failed when loaded, no PID, nonzero exit", () => {
    expect(classifyHealth(true, null, 1)).toBe("failed");
    expect(classifyHealth(true, null, -1)).toBe("failed");
    expect(classifyHealth(true, null, 255)).toBe("failed");
  });

  it("loaded-idle when loaded, no PID, zero exit", () => {
    expect(classifyHealth(true, null, 0)).toBe("loaded-idle");
  });

  it("loaded-idle when loaded, no PID, null exit", () => {
    expect(classifyHealth(true, null, null)).toBe("loaded-idle");
  });

  it("pid of 0 is not running — launchctl reports 0 for no-PID", () => {
    expect(classifyHealth(true, 0, 0)).toBe("loaded-idle");
  });
});

// --- formatSchedule ---

describe("formatSchedule", () => {
  it("calendar with single interval", () => {
    const result = formatSchedule({
      StartCalendarInterval: { Hour: 4, Minute: 0 },
    });
    expect(result.type).toBe("calendar");
    expect(result.label).toBe("04:00");
  });

  it("calendar with array of intervals", () => {
    const result = formatSchedule({
      StartCalendarInterval: [
        { Weekday: 1, Hour: 9, Minute: 30 },
        { Weekday: 5, Hour: 17, Minute: 0 },
      ],
    });
    expect(result.type).toBe("calendar");
    expect(result.label).toBe("Mon 09:30, Fri 17:00");
  });

  it("calendar with only Minute (hourly)", () => {
    const result = formatSchedule({
      StartCalendarInterval: { Minute: 15 },
    });
    expect(result.type).toBe("calendar");
    expect(result.label).toBe("*:15");
  });

  it("Day-only interval distinct from plain daily", () => {
    const daily = formatSchedule({
      StartCalendarInterval: { Hour: 4, Minute: 30 },
    });
    const monthly = formatSchedule({
      StartCalendarInterval: { Day: 1, Hour: 4, Minute: 30 },
    });
    expect(daily.label).toBe("04:30");
    expect(monthly.label).toBe("day 1 04:30");
    expect(monthly.label).not.toBe(daily.label);
  });

  it("Month+Day interval distinct from plain daily", () => {
    const daily = formatSchedule({
      StartCalendarInterval: { Hour: 5, Minute: 35 },
    });
    const annual = formatSchedule({
      StartCalendarInterval: { Month: 5, Day: 6, Hour: 5, Minute: 35 },
    });
    expect(daily.label).toBe("05:35");
    expect(annual.label).toBe("May 6 05:35");
    expect(annual.label).not.toBe(daily.label);
  });

  it("weekday index mapping", () => {
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    for (let i = 0; i < 7; i++) {
      const result = formatSchedule({
        StartCalendarInterval: { Weekday: i, Hour: 0, Minute: 0 },
      });
      expect(result.label).toBe(`${days[i]} 00:00`);
    }
  });

  it("interval in seconds", () => {
    expect(formatSchedule({ StartInterval: 30 })).toEqual({
      type: "interval",
      label: "every 30s",
    });
  });

  it("interval in minutes", () => {
    expect(formatSchedule({ StartInterval: 300 })).toEqual({
      type: "interval",
      label: "every 5m",
    });
  });

  it("interval in hours", () => {
    expect(formatSchedule({ StartInterval: 7200 })).toEqual({
      type: "interval",
      label: "every 2h",
    });
  });

  it("interval in days", () => {
    expect(formatSchedule({ StartInterval: 86400 })).toEqual({
      type: "interval",
      label: "every 1d",
    });
  });

  it("WatchPaths", () => {
    expect(formatSchedule({ WatchPaths: ["/tmp/trigger"] })).toEqual({
      type: "watch",
      label: "file watch",
    });
  });

  it("persistent with KeepAlive", () => {
    expect(formatSchedule({ KeepAlive: true })).toEqual({
      type: "persistent",
      label: "persistent",
    });
  });

  it("persistent with KeepAlive dict (SuccessfulExit pattern)", () => {
    expect(
      formatSchedule({ KeepAlive: { SuccessfulExit: false } })
    ).toEqual({ type: "persistent", label: "persistent" });
  });

  it("persistent with RunAtLoad only", () => {
    expect(formatSchedule({ RunAtLoad: true })).toEqual({
      type: "persistent",
      label: "persistent",
    });
  });

  it("on demand when nothing else matches", () => {
    expect(formatSchedule({})).toEqual({
      type: "demand",
      label: "on demand",
    });
  });

  it("calendar takes priority over KeepAlive", () => {
    const result = formatSchedule({
      StartCalendarInterval: { Hour: 4, Minute: 0 },
      KeepAlive: true,
    });
    expect(result.type).toBe("calendar");
  });

  it("interval takes priority over WatchPaths", () => {
    const result = formatSchedule({
      StartInterval: 3600,
      WatchPaths: ["/tmp/x"],
    });
    expect(result.type).toBe("interval");
  });
});

// --- getJobLogNames ---

describe("getJobLogNames", () => {
  it("run-job keys on the <job-name> arg, not the command path", () => {
    // run-job icloud-inbox-sweep python3 sweep.py — jobs.jsonl is keyed
    // "icloud-inbox-sweep" (args[1]), never "python3" (basename of args[2]).
    expect(
      getJobLogNames({
        ProgramArguments: [
          "/Users/tester/launchd-jobs/run-job",
          "inbox-sweep",
          "/opt/homebrew/bin/python3",
          "/Users/tester/dev/utils/inbox-sweep/sweep.py",
          "--execute",
        ],
      })
    ).toEqual(["inbox-sweep"]);
  });

  it("run-job job-name differs from the script basename even for shell scripts", () => {
    // run-job db-backup .../backup-db.sh — key is "db-backup".
    expect(
      getJobLogNames({
        ProgramArguments: [
          "/Users/tester/launchd-jobs/run-job",
          "db-backup",
          "/Users/tester/launchd-jobs/scripts/backup-db.sh",
        ],
      })
    ).toEqual(["db-backup"]);
  });

  it("returns [] for a run-job invocation missing its command", () => {
    expect(
      getJobLogNames({
        ProgramArguments: ["/Users/tester/launchd-jobs/run-job", "lonely"],
      })
    ).toEqual([]);
  });

  it("returns [] for a direct program (not run-job/run-dir)", () => {
    expect(
      getJobLogNames({
        ProgramArguments: ["/usr/bin/node", "server.js"],
      })
    ).toEqual([]);
  });

  it("returns [] when there are no ProgramArguments", () => {
    expect(getJobLogNames({ Program: "/usr/bin/true" })).toEqual([]);
  });
});

// --- resolveRunJobScript ---

describe("resolveRunJobScript", () => {
  it("skips the interpreter and returns the script", () => {
    expect(
      resolveRunJobScript([
        "/opt/homebrew/bin/python3",
        "/Users/tester/dev/utils/inbox-sweep/sweep.py",
        "--pre-sync",
        "--execute",
      ])
    ).toBe("/Users/tester/dev/utils/inbox-sweep/sweep.py");
  });

  it("returns a directly-invoked script unchanged", () => {
    expect(
      resolveRunJobScript(["/Users/tester/launchd-jobs/scripts/backup-db.sh", "--full"])
    ).toBe("/Users/tester/launchd-jobs/scripts/backup-db.sh");
  });

  it("handles bare interpreter names (not just absolute paths)", () => {
    expect(resolveRunJobScript(["node", "server.js"])).toBe("server.js");
  });

  it("skips env then the interpreter (env python3 x.py)", () => {
    expect(resolveRunJobScript(["/usr/bin/env", "python3", "x.py"])).toBe("x.py");
  });

  it("falls back to the first arg when everything is an interpreter/flag", () => {
    expect(resolveRunJobScript(["python3", "-V"])).toBe("python3");
  });
});

// --- route security ---

describe("route security", () => {
  it("does not resolve metacharacter, traversal, or unknown labels", () => {
    expect(findPlistPath("foo;id")).toBeNull();
    expect(findPlistPath("..%2F..%2Fetc%2Fhosts")).toBeNull();
    expect(findPlistPath("com.example.tarmac.test-does-not-exist")).toBeNull();
  });

  it("does not inspect an encoded traversal path", async () => {
    const app = createLaunchdApp();
    const response = await app.request("/api/..%2F..%2Fetc%2Fhosts/script");

    expect(response.status).toBe(404);
  });

  it("rejects hostile POST origins while allowing originless requests to reach the label gate", async () => {
    const app = createLaunchdApp();
    const hostile = await app.request("/api/x/restart", {
      method: "POST",
      headers: { Origin: "http://evil.example" },
    });
    const originless = await app.request("/api/com.example.tarmac.test-does-not-exist/restart", {
      method: "POST",
    });

    expect(hostile.status).toBe(403);
    expect(originless.status).toBe(404);
  });
});

// --- audit helpers ---

describe("parseJobsJsonl", () => {
  it("parses valid lines and tolerates a partial final line", () => {
    const text = [
      '{"ts":"2026-07-01T00:00:00Z","job":"a","exit":0}',
      '{"ts":"2026-07-01T01:00:00Z","job":"b","exit":1}',
      '{"ts":"2026-07-01T02:00:00Z","job":"c","ex', // truncated
    ].join("\n");
    const entries = parseJobsJsonl(text);
    expect(entries).toEqual([
      { job: "a", exit: 0, ts: "2026-07-01T00:00:00Z", duration: null, output: "" },
      { job: "b", exit: 1, ts: "2026-07-01T01:00:00Z", duration: null, output: "" },
    ]);
  });

  it("keeps duration and the full stored output", () => {
    const output = "x".repeat(16_024);
    const line = JSON.stringify({ ts: "2026-07-01T00:00:00Z", job: "a", exit: 0, duration: 12, output });
    expect(parseJobsJsonl(line)).toEqual([
      { job: "a", exit: 0, ts: "2026-07-01T00:00:00Z", duration: 12, output },
    ]);
  });

  it("skips garbage lines without throwing", () => {
    expect(parseJobsJsonl("not-json\n\n{bad}\n")).toEqual([]);
  });
});

describe("oldestEntryAgeDays", () => {
  const now = Math.floor(Date.parse("2026-10-20T12:00:00Z") / 1000);
  it("measures from the oldest entry regardless of order", () => {
    const entries = [{ ts: "2026-10-19T12:00:00Z" }, { ts: "2026-08-21T12:00:00Z" }, { ts: "bad" }];
    expect(oldestEntryAgeDays(entries, now)).toBe(60);
  });

  it("returns null when no entry has a usable ts", () => {
    expect(oldestEntryAgeDays([{ ts: "" }], now)).toBeNull();
  });
});

describe("parseTsEpoch", () => {
  it("parses plain Z timestamps", () => {
    expect(parseTsEpoch("2026-07-01T12:00:00Z")).toBe(
      Math.floor(Date.parse("2026-07-01T12:00:00Z") / 1000)
    );
  });

  it("strips fractional seconds like bash sub", () => {
    expect(parseTsEpoch("2026-07-01T12:00:00.123Z")).toBe(
      Math.floor(Date.parse("2026-07-01T12:00:00Z") / 1000)
    );
  });

  it("returns null for empty/invalid", () => {
    expect(parseTsEpoch("")).toBeNull();
    expect(parseTsEpoch("nope")).toBeNull();
  });
});

describe("computeSustainedFailures", () => {
  it("flags 3+ consecutive non-zero exits from the newest run", () => {
    const entries = [
      { job: "x", exit: 0, ts: "2026-07-01T00:00:00Z" },
      { job: "x", exit: 1, ts: "2026-07-02T00:00:00Z" },
      { job: "x", exit: 2, ts: "2026-07-03T00:00:00Z" },
      { job: "x", exit: 3, ts: "2026-07-04T00:00:00Z" },
      { job: "y", exit: 1, ts: "2026-07-04T00:00:00Z" },
      { job: "y", exit: 1, ts: "2026-07-05T00:00:00Z" },
    ];
    const result = computeSustainedFailures(entries);
    expect(result).toEqual([
      { job: "x", count: 3, lastExit: 3, since: "2026-07-02T00:00:00Z" },
    ]);
  });

  it("counts the full consecutive streak, not a fixed 5-run window", () => {
    const entries = [];
    for (let i = 1; i <= 8; i++) {
      entries.push({ job: "long", exit: i, ts: `2026-07-${String(i).padStart(2, "0")}T00:00:00Z` });
    }
    const result = computeSustainedFailures(entries);
    expect(result).toHaveLength(1);
    expect(result[0].count).toBe(8);
    expect(result[0].lastExit).toBe(8);
    expect(result[0].since).toBe("2026-07-01T00:00:00Z");
  });

  it("does not flag when newest run succeeded even if prior 3 failed", () => {
    const entries = [
      { job: "z", exit: 1, ts: "2026-07-01T00:00:00Z" },
      { job: "z", exit: 1, ts: "2026-07-02T00:00:00Z" },
      { job: "z", exit: 1, ts: "2026-07-03T00:00:00Z" },
      { job: "z", exit: 0, ts: "2026-07-04T00:00:00Z" },
    ];
    expect(computeSustainedFailures(entries)).toEqual([]);
  });

  it("ignores null exits when building the completed sequence", () => {
    const entries = [
      { job: "n", exit: 1, ts: "2026-07-01T00:00:00Z" },
      { job: "n", exit: null, ts: "2026-07-02T00:00:00Z" },
      { job: "n", exit: 2, ts: "2026-07-03T00:00:00Z" },
      { job: "n", exit: 3, ts: "2026-07-04T00:00:00Z" },
    ];
    const result = computeSustainedFailures(entries);
    expect(result).toEqual([
      { job: "n", count: 3, lastExit: 3, since: "2026-07-01T00:00:00Z" },
    ]);
  });
});

describe("resolveWrapperTarget", () => {
  it("resolves run-job target interpreter-aware", () => {
    expect(
      resolveWrapperTarget([
        "/Users/tester/launchd-jobs/run-job",
        "inbox-sweep",
        "python3",
        "/Users/tester/dev/utils/sweep.py",
      ])
    ).toBe("/Users/tester/dev/utils/sweep.py");
  });

  it("resolves run-dir target as args[1]", () => {
    expect(
      resolveWrapperTarget([
        "/Users/tester/launchd-jobs/run-dir",
        "/Users/tester/launchd-jobs/nightly",
      ])
    ).toBe("/Users/tester/launchd-jobs/nightly");
  });

  it("returns null for a direct program", () => {
    expect(resolveWrapperTarget(["/usr/bin/node", "server.js"])).toBeNull();
  });
});

describe("GET /api/audit", () => {
  // Live path does per-pid lsof for node-drift — budget room beyond the 5s default.
  it("returns the audit envelope shape", async () => {
    const app = createLaunchdApp();
    const response = await app.request("/api/audit");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      timestamp: expect.any(String),
      summary: {
        total: expect.any(Number),
        running: expect.any(Number),
        failed: expect.any(Number),
        idle: expect.any(Number),
        loaded: expect.any(Number),
        scheduled: expect.any(Number),
      },
      issues: expect.any(Array),
      incomplete: expect.any(Array),
    });
    for (const issue of body.issues) {
      expect(issue).toEqual(
        expect.objectContaining({
          severity: expect.stringMatching(/^(error|warning|info)$/),
          category: expect.any(String),
          label: expect.any(String),
          issue: expect.any(String),
          detail: expect.any(String),
        })
      );
    }
  }, 60_000);
});

// --- extractPort ---

describe("extractPort", () => {
  it("extracts PORT from EnvironmentVariables", () => {
    expect(
      extractPort({ EnvironmentVariables: { PORT: "9111" } })
    ).toBe(9111);
  });

  it("extracts *_PORT suffixed keys", () => {
    expect(
      extractPort({ EnvironmentVariables: { SERVICE_PORT: "9105" } })
    ).toBe(9105);
  });

  it("PORT takes precedence (first match wins)", () => {
    expect(
      extractPort({
        EnvironmentVariables: { PORT: "9100", APP_PORT: "9200" },
      })
    ).toBe(9100);
  });

  it("returns null when no EnvironmentVariables", () => {
    expect(extractPort({})).toBeNull();
  });

  it("returns null when no port keys", () => {
    expect(
      extractPort({ EnvironmentVariables: { HOME: "/Users/tester", PATH: "/usr/bin" } })
    ).toBeNull();
  });

  it("returns null for non-numeric port value", () => {
    expect(
      extractPort({ EnvironmentVariables: { PORT: "not-a-number" } })
    ).toBeNull();
  });

  it("ignores PORT key that doesn't end with _PORT", () => {
    expect(
      extractPort({ EnvironmentVariables: { PASSPORT: "12345" } })
    ).toBeNull();
  });
});

describe("ranRecently", async () => {
  const { ranRecently } = await import("./launchd.ts");
  it("matches job names exactly, not by substring", () => {
    const j = { label: "com.x.cron.sweep", program: "/bin/sh", programArgs: ["/bin/sh", "x"] };
    expect(ranRecently(j, new Set(["inbox-sweep"]))).toBe(false);
    expect(ranRecently(j, new Set(["sweep"]))).toBe(true);
  });
  it("uses the run-job name from the arguments", () => {
    const j = { label: "com.x.cron.nightly", program: "/u/run-job", programArgs: ["/u/run-job", "icloud-inbox-sweep", "python3", "s.py"] };
    expect(ranRecently(j, new Set(["icloud-inbox-sweep"]))).toBe(true);
  });
});

describe("unregisteredListeners", async () => {
  const { unregisteredListeners, parseLsofListeners } = await import("./launchd.ts");
  const jobs = [
    { label: "com.x.viewer", pid: 10 },
    { label: "com.x.hub", pid: 20 },
    { label: "com.x.wrapped", pid: 30 },
    { label: "com.x.known", pid: 40 },
    { label: "com.x.idle", pid: null },
  ];
  const parents = new Map([[10, 1], [20, 1], [30, 1], [31, 30], [40, 1], [99, 1]]);
  const listeners = parseLsofListeners(
    ["p10", "f3", "n127.0.0.1:8790", "p20", "n127.0.0.1:9100", "n127.0.0.1:51990", "p31", "n*:18080", "p40", "n127.0.0.1:3211", "p99", "n127.0.0.1:5000", ""].join("\n")
  );
  const found = unregisteredListeners(jobs, listeners, parents, new Set([9100]), new Set(["com.x.known"]));
  it("reports jobs serving only unregistered ports, including through a wrapper's child", () => {
    expect(found).toEqual([
      { label: "com.x.viewer", addrs: ["127.0.0.1:8790"] },
      { label: "com.x.wrapped", addrs: ["*:18080"] },
    ]);
  });
});
