# Development

## Prerequisites

- Windows 10/11 x64, Windows PowerShell 5.1 or PowerShell 7
- [Bun](https://bun.sh) ≥ 1.2 (built and tested with 1.4.5)
- Git; OpenCode (optional for most tests)

## Commands

```powershell
bun install --frozen-lockfile
.\scripts\dev.ps1 status          # run from source (args forwarded)
.\scripts\test.ps1                # typecheck + lint + tests
.\scripts\build.ps1               # quality gates + dist\paradox-focuscode.exe
.\scripts\package.ps1             # release\: exe, portable zip, SBOM, SHA256SUMS.txt
.\scripts\doctor.ps1
```

Equivalent package scripts: `bun run typecheck`, `bun run lint`, `bun test`, `bun run build`.

Tests never touch your real settings: they use temporary directories via `PARADOX_FOCUSCODE_HOME`, mocked
`fetch`/DNS/spawn, and harmless fixture child processes.

## Test layout

| File | Covers |
|---|---|
| `redact.test.ts` | secret redaction |
| `config.test.ts` | schema, validation, migration, atomic save/backup |
| `retry.test.ts` | backoff, jitter, Retry-After, circuit breaker |
| `providers.test.ts` | adapters with mocked HTTP, error classification, secrets, fallback opt-in |
| `process.test.ts` | detection, spawn safety, exit classification, supervisor (mocked + real processes) |
| `recovery.test.ts` | checkpoints, resume plans, reset/backup/restore, allowlist, traversal guards |
| `profiles.test.ts` | profile validation, rendering, CRUD, import/export |
| `diagnostics.test.ts` | connectivity, update check, OpenCode config inspection |
| `safety.test.ts` | static invariants (no IP rotation, no kill-by-name, no auth deletion, no telemetry) and log redaction |

## Release checklist

1. Bump `version` in `package.json` and `src/shared/constants.ts`; update `CHANGELOG.md`.
2. `.\scripts\build.ps1` then `.\scripts\package.ps1`.
3. `bun audit` — review findings.
4. Create a GitHub release `vX.Y.Z` and upload everything in `release\`.
5. `paradox-focuscode update-check --verify release\paradox-focuscode.exe`.

Builds use `bun build --compile --target=bun-windows-x64` with a frozen lockfile and pinned dependency
versions. Byte-for-byte reproducibility across Bun versions is not guaranteed; pin the same Bun version.
