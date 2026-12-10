# Paradox FocusCode

A Windows-first control layer for [OpenCode](https://opencode.ai). It makes AI coding sessions easier to
**launch, monitor, recover and continue** across the model providers you are authorized to use.

```
█▀█ ▄▀█ █▀█ ▄▀█ █▀▄ █▀█ ▀▄▀
█▀▀ █▀█ █▀▄ █▀█ █▄▀ █▄█ █ █   Paradox FocusCode v0.1.0 · control layer for OpenCode

┌─ Status ─────────────────────────────────────────────────────────────────────┐
│ OpenCode          installed 1.x.y (path: C:\Users\you\.opencode\bin\opencode.exe)
│ Model             anthropic/claude-…                                         │
│ Process           not running                                                │
│ Task              Fix login bug · interrupted                                │
│ Autorestart       on max 3, backoff 1500–30000ms                             │
└──────────────────────────────────────────────────────────────────────────────┘
  L Launch   M Choose model   P Profiles   C Check providers   R Recover
  X Reset    D Diagnostics    S Settings   Q Exit
```

## What it does

| Feature | How |
|---|---|
| Branded launcher & dashboard | Keyboard-driven TUI (`paradox-focuscode` with no arguments) |
| OpenCode integration | Detects OpenCode on PATH / known install locations / configured path, verifies `--version`, launches it with an argument array (no shell) |
| Autorestart | Supervisor restarts OpenCode after a crash with exponential backoff + jitter, a restart cap, a stable-run counter reset, a visible countdown you can cancel, and never after you exit |
| Automatic continuation | Restarts use OpenCode's documented `--continue`; interrupted tasks are checkpointed and can be resumed with `recover` |
| Provider & model selection | OpenRouter, OpenAI, Anthropic, Google Gemini and custom OpenAI-compatible endpoints; model choice is passed to OpenCode via `--model` |
| Usage display | Only provider-reported values (currently OpenRouter's `/api/v1/key`), otherwise “Not provided by this provider”. Reset times are never guessed |
| Fallback | Optional, user-configured list; cross-provider fallback is **off by default** and always asks first |
| Reset center | Dry-run previews, timestamped backups with SHA-256 manifests, typed confirmation, restore |
| Prompt profiles | Transparent, user-authored instruction presets with variables and preview (8 starters included) |
| Diagnostics | DNS/HTTPS reachability per provider, latency, read-only proxy view, redacted export |
| Security | Keys from env vars or Windows Credential Manager, redacted logs, no telemetry |

### What it deliberately does **not** do

No IP rotation, VPN/Tor/WARP cycling, account cycling, fake identities, credential deletion to get new free
quota, rate-limit evasion or safety-control bypass. Usage limits are set by each provider’s plans and
policies — this tool never promises unlimited usage.

## Install (Windows 10/11 x64)

1. Install OpenCode with its official method (see the [OpenCode docs](https://opencode.ai/docs)), e.g.
   `npm install -g opencode-ai`.
2. Download `paradox-focuscode.exe` (or the portable ZIP) and `SHA256SUMS.txt` from the
   [latest release](https://github.com/Paradox-ultra/paradox-focuscode/releases/latest).
3. Verify the checksum:
   ```powershell
   (Get-FileHash .\paradox-focuscode.exe -Algorithm SHA256).Hash
   ```
   and compare it with the line in `SHA256SUMS.txt`.
4. Run it directly, or install for your user (no admin rights) from the extracted ZIP:
   ```powershell
   .\scripts\install.ps1 -AddToPath
   ```
   `-AddToPath` and `-StartMenuShortcut` are opt-in; without them nothing outside the install folder changes.

> The executable is not Authenticode-signed yet, so Windows SmartScreen may show a warning. Verify the
> SHA-256 checksum before running it.

## Quick start

```powershell
paradox-focuscode doctor                 # check OpenCode, git, config, credentials
paradox-focuscode secrets set openrouter # store an API key in Windows Credential Manager (input hidden)
paradox-focuscode providers              # health + provider-reported usage
paradox-focuscode models openrouter --search claude
paradox-focuscode models use openrouter/anthropic/claude-sonnet-4
paradox-focuscode launch --task "Fix login bug" --profile test-driven-development
paradox-focuscode recover                # resume after an interruption
paradox-focuscode reset cache --dry-run  # preview a reset
```

Run `paradox-focuscode --help` for all commands. Every command supports `--json`, `--no-color` and
`--non-interactive`.

## Documentation

- [Architecture](docs/ARCHITECTURE.md) · [Configuration](docs/CONFIGURATION.md) · [Providers](docs/PROVIDERS.md)
- [Recovery, reset & resume](docs/RECOVERY.md) · [Security](docs/SECURITY.md) · [Privacy](docs/PRIVACY.md)
- [Development](docs/DEVELOPMENT.md) · [Changelog](CHANGELOG.md)

## Known limitations

- Paradox FocusCode does not read OpenCode’s conversation history or auth store. Resume uses OpenCode’s
  documented `--continue` / `--session` flags; it cannot verify *what* the model had finished.
- Provider health and models are checked with keys known to Paradox FocusCode (env vars / Credential
  Manager). Keys stored only inside OpenCode are not visible to it (by design).
- Profiles are passed via OpenCode’s `--prompt` flag when the installed OpenCode supports it and the
  launcher is a native `.exe`; otherwise the rendered profile is copied to the clipboard for you to paste.
- Provider-side failures *inside* an OpenCode session are handled by OpenCode itself; the supervisor
  reacts to process exits.
- Windows is the primary target. The source also runs on macOS/Linux with Bun, but that is not tested.

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Not affiliated with OpenCode or any model provider.
