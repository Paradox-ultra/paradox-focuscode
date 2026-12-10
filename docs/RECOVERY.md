# Recovery, reset, backup, restore and resume

## Autorestart

When OpenCode exits, the exit is classified:

| Exit | Action |
|---|---|
| Code 0 | Clean — no restart |
| You pressed Ctrl+C / closed OpenCode (incl. Windows `STATUS_CONTROL_C_EXIT`) | User exit — no restart |
| Any other code / signal | Crash — restart with backoff |
| Could not start | Spawn error — stop |

Restarts use `delay = min(maxBackoff, initial × 2^(n-1))`, jittered to 50–100 %. A countdown is shown;
press **C** or **Ctrl+C** to cancel. After `maxRestarts` consecutive crashes the circuit opens and the
task is marked *interrupted*. A run longer than `stableWindowMs` resets the counter. Restarts pass
`--continue` so OpenCode reopens the last session (disable with `supervisor.resumeOnRestart: false`).

## Checkpoints and resume

Each `launch` creates a checkpoint with only: working directory, task title/summary, optional session id,
provider/model, profile id, state, timestamps and flagged destructive steps. No prompts, transcripts or
source code are saved.

```powershell
paradox-focuscode recover                 # interactive: Resume / copy Summary / Fallback / mark Complete
paradox-focuscode recover --print-summary # copyable text to paste into any session
paradox-focuscode recover --resume --yes  # non-interactive relaunch
paradox-focuscode recover list
paradox-focuscode recover note <id> "ran DB migration"   # flag a destructive step
paradox-focuscode recover complete <id> | delete <id> | export <id> | prune
```

Resume uses OpenCode's documented `--session <id>` (if one was recorded with `launch --session`) or
`--continue`. Paradox FocusCode **never replays commands**. The resume summary tells the model to inspect
the working tree first and not to rerun flagged destructive steps without asking.

A resume is only reported as successful when the relaunched OpenCode process exits cleanly.

## Reset center

```powershell
paradox-focuscode reset                       # menu
paradox-focuscode reset cache --dry-run       # preview only
paradox-focuscode reset settings              # preview, then type RESET
paradox-focuscode reset logs --non-interactive --confirm RESET
```

| Mode | Effect |
|---|---|
| `restart` | Relaunch OpenCode under supervision with `--continue` |
| `cache` | Delete files in Paradox FocusCode's cache folder |
| `settings` | Replace `config.json` with defaults |
| `state` | Delete runtime state (last launch/exit/failure) |
| `logs` | Delete Paradox FocusCode logs |
| `checkpoints` | Delete task checkpoints |
| `opencode-config` | Inspect OpenCode's `opencode.json`; offer previewable patches (backup first) |
| `reauth` | Run the official `opencode auth login` |
| `backups` / `restore <id>` | List / restore a backup |

Rules enforced in code:

- Scripted (`--non-interactive`) resets are dry-runs unless `--confirm RESET` is passed.
- Every target is checked against an allowlist of Paradox FocusCode's own directories and a denylist of
  credential-like files (`auth.json`, `.ssh`, `*.pem`, cookies, …).
- A timestamped backup with a SHA-256 manifest is written before any change; each result is verified and
  partial failures are reported.
- Restore re-validates every manifest entry (no path traversal, checksum must match) and backs up any file
  it would overwrite.
- OpenCode credentials, provider auth, network/VPN/proxy/DNS settings and account identity are never
  touched.
