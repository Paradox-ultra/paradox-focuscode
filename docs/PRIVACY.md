# Privacy

- **No telemetry.** Nothing is sent to the authors. `privacy.telemetryEnabled` can only be `false`.
- **Local only.** Settings, logs, checkpoints and backups stay on your machine.
- **No prompt or code collection.** Checkpoints store only directory, task title/summary, optional session
  id, provider/model, profile id, state and timestamps.
- **Network calls** are made only to: provider APIs you configure (health, model lists, usage), the GitHub
  Releases API when you run `update-check`, and unauthenticated `HEAD` requests during `diagnostics`.
- **Redaction.** API keys, bearer tokens, cookies, auth headers, query-string secrets and sensitive
  environment variables are redacted from logs, `--json` output and exports. Exports also replace your
  home folder and username.

## Retention

| Data | Default | Control |
|---|---|---|
| Logs | 14 days | `privacy.logRetentionDays`, `logs --prune`, `reset logs` |
| Checkpoints | 14 days (non-active) | `privacy.checkpointRetentionDays`, `recover prune`, `reset checkpoints` |
| Backups | kept until removed | `uninstall` |

## Export and erase

```powershell
paradox-focuscode diagnostics --export report.json   # redacted
paradox-focuscode logs --export logs.jsonl           # redacted
paradox-focuscode recover export <id>
paradox-focuscode uninstall                          # erases all Paradox FocusCode data; OpenCode untouched
```
