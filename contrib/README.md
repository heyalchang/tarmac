# Scheduled-job wrappers

`run-job` is a reference wrapper that runs one command and appends a structured result to the jobs log. `run-dir` runs each executable file in a directory through `run-job`, using each script's filename as its job name. `run-job` requires `python3` on the PATH for JSON encoding; if the run record cannot be written (no python3, unwritable log), it reports on stderr and exits 74 even when the command succeeded. `run-dir` runs regular executable files, skipping dotfiles and `*.txt` — the same set tarmac lists.

The log is append-only JSONL with one object per line:

```json
{"ts":"ISO-8601 UTC","job":"string","exit":0,"duration":12,"output":"string"}
```

The field contract is `{"ts": ISO-8601 UTC, "job": string, "exit": int, "duration": seconds, "output": string}`. Output longer than 16,000 characters keeps its first and last 8,000 with an elision marker between them. Tarmac keys runs on the `<job-name>` argument passed to `run-job`; `run-dir` uses each script's filename.

By default both `run-job` and tarmac use `~/launchd-jobs/logs/jobs.jsonl`. Set `TARMAC_JOBS_LOG` to use a different path — both honor it, and it must point writer and reader at the same file. Rotate or otherwise bound the file externally: tarmac reads the whole file to determine last-run state and reports a rotation warning when the oldest entry is more than 60 days old, which assumes the reference 45-day retention with weekly rotation.
