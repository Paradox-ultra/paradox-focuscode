# Architecture

Paradox FocusCode is a single TypeScript program compiled with Bun into a standalone Windows executable.
Business logic is separated from the terminal UI so a GUI could reuse it later.

```
src/
  cli/            argument parsing, AppContext, commands/, TUI dashboard, terminal styling
  core/           config schema + migration, atomic file IO, paths/allowlist, logger, redaction, exec, state
  opencode/       detection, child process management, read-only OpenCode config inspection
  providers/      provider adapters, error classification, fallback planning, credential store
  recovery/       supervisor, retry/backoff/circuit breaker, task checkpoints + resume planning
  reset/          reset planning, backups (SHA-256 manifests), restore
  prompts/        prompt profile schema/manager, starter profiles
  diagnostics/    environment, connectivity, update check
tests/            bun:test unit, integration and safety tests
scripts/          PowerShell scripts (dev, build, test, doctor, package, install, uninstall) and SBOM
```

## Data flow: `launch`

1. `AppContext` resolves app paths and loads/validates the config (zod schema, migrations).
2. `detectOpenCode` searches configured path → PATH → known install locations and runs `opencode --version`.
3. Arguments are assembled as an **array**: configured `launchArgs`, `--model provider/model`, optional
   `--session`/`--continue`, profile `--prompt` (when supported), and passthrough args.
4. A task checkpoint is created (`state: active`, minimal metadata only).
5. `supervise()` spawns OpenCode with inherited stdio (OpenCode owns the terminal) and waits for exit.
   Exit is classified as `clean`, `user_cancelled`, `crash` or `spawn_error`.
6. On a crash, the supervisor computes a jittered exponential backoff, shows a cancellable countdown, and
   restarts using `--continue` — up to `maxRestarts` consecutive failures (reset after a stable run).
7. State (`state.json`), checkpoint and redacted log entries are updated at every step.

## Process ownership

Only the PID returned by `spawn()` is ever tracked or stopped. Tree termination (`taskkill /PID <pid> /T`)
is used solely for that PID, e.g. when a capture command times out. Nothing is located or killed by name.

## Dependency injection

Process spawning, filesystem location, clock, randomness, HTTP `fetch`, DNS resolution and the credential
backend are injected, which lets tests exercise rate limits, auth expiry, DNS failures, timeouts, crashes
and restarts deterministically.

## Storage

Small versioned JSON files with atomic writes (temp file + rename). SQLite was not needed.

| Data | Location |
|---|---|
| Settings, prompt profiles | `%APPDATA%\ParadoxFocusCode` |
| Logs, checkpoints, state, cache, backups | `%LOCALAPPDATA%\ParadoxFocusCode` |

`PARADOX_FOCUSCODE_HOME` overrides both (used by tests and portable setups).
