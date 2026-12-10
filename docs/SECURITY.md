# Security

## Threat model

| Asset | Threat | Mitigation |
|---|---|---|
| Provider API keys | Leak via config, logs, diffs, diagnostics, process list | Keys only in env vars or Windows Credential Manager (passed over stdin pipes, never argv); all log/print/export paths run through redaction; Google key sent as a header, not in URLs |
| OpenCode credentials | Deletion or exfiltration | Never read; reset allowlist excludes all non-app paths; static tests forbid writes to `auth.json` |
| User's other processes | Killed by mistake | Only the PID we spawned is stopped; no kill-by-name (enforced by tests) |
| User files | Destroyed by reset/restore | App-owned allowlist + credential denylist, backups with SHA-256 manifests, typed confirmation, dry-run default for scripts |
| Command execution | Shell injection via model names / args | Argument arrays without a shell; `.cmd` shims reject `" & \| < > ^ % !` and newlines |
| Imported profiles / backups | Path traversal, oversized input | Strict zod schemas, 64 KB limit, slug ids, `safeJoin` on every file path, manifest re-validation |
| Updates | Malicious binary | No auto-update; `update-check` is read-only; `--verify` checks a manual download against published SHA-256 sums |
| Privacy | Prompts/code sent elsewhere | No telemetry; diagnostics are unauthenticated `HEAD` requests; cross-provider fallback is opt-in and confirmed |

## Trust boundaries

- **OpenCode** is a separate program; Paradox FocusCode interacts only through its documented CLI flags
  (`--version`, `--model`, `--continue`, `--session`, `--prompt`, `auth login`) and reads its JSON config.
- **Providers** are reached only over HTTPS (http allowed for localhost custom endpoints).
- **Windows Credential Manager** is accessed via advapi32 `CredRead/CredWrite/CredDelete` through Windows
  PowerShell with plain (non-encoded) script text.

## Hardening checklist

- [x] No embedded credentials
- [x] No administrator rights required; `doctor` warns when elevated
- [x] No services, scheduled tasks, startup entries or hidden persistence
- [x] No obfuscated PowerShell, no remote script execution, no download-and-execute, no self-modifying updater
- [x] Never disables Defender, SmartScreen, firewall or endpoint protection
- [x] Never changes PATH unless `install.ps1 -AddToPath` is used; never changes proxy/VPN/DNS
- [x] Atomic writes, backups before modification
- [x] Safety test suite (`tests/safety.test.ts`)
- [x] SBOM (`release/sbom.cdx.json`) and `bun audit` on release
- [ ] Authenticode code signing (not yet available — verify SHA-256 instead)

## Reporting

Please report vulnerabilities privately via GitHub Security Advisories on the repository.
