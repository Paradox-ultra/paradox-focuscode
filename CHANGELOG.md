# Changelog

## 0.1.0 — 2026-12-10

First release.

- Interactive dashboard and CLI (`launch`, `status`, `providers`, `models`, `secrets`, `config`, `profiles`,
  `recover`, `reset`, `diagnostics`, `logs`, `update-check`, `doctor`, `uninstall`) with `--json`,
  `--no-color`, `--non-interactive` and `--yes`.
- OpenCode detection (configured path, PATH, known install locations) with `--version` validation; safe
  launching (argument arrays; `.cmd` shims guarded against shell metacharacters).
- Supervisor: bounded autorestart with exponential backoff and jitter, stable-window reset, circuit
  breaker, cancellable countdown, never restarts after user exit; restarts resume with `--continue`.
- Task checkpoints with retention, stale detection, destructive-step flags and copyable resume summaries.
- Providers: OpenRouter (models + provider-reported key usage), OpenAI, Anthropic, Google Gemini, custom
  OpenAI-compatible endpoints; error classification with `Retry-After`; opt-in fallback planning.
- API keys from environment variables or Windows Credential Manager.
- Reset center with dry-run previews, SHA-256-verified backups, typed confirmation and restore;
  OpenCode config inspection with previewable, backed-up patches; official re-authentication flow.
- Prompt profiles: CRUD, variables, preview, import/export, eight starter profiles; profiles claiming to
  bypass safeguards are rejected.
- Diagnostics: DNS/HTTPS reachability and latency per provider, read-only proxy view, redacted export.
- Redacted structured logs with retention; no telemetry.
- Windows scripts: dev, build, test, doctor, package, install, uninstall; CycloneDX SBOM; SHA256SUMS.
