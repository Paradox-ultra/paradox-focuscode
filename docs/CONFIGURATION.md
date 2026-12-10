# Configuration

File: `%APPDATA%\ParadoxFocusCode\config.json` (`paradox-focuscode config path`). It is created the first
time you save a setting; until then defaults apply. Unknown keys are rejected.

```powershell
paradox-focuscode config show
paradox-focuscode config get supervisor.maxRestarts
paradox-focuscode config set supervisor.maxRestarts 5        # shows a diff and asks first
paradox-focuscode config set opencode.launchArgs '["--print-logs"]'
paradox-focuscode config edit                                 # opens in Notepad / $EDITOR, then validates
```

Every save validates the whole file, backs up the previous version to
`%LOCALAPPDATA%\ParadoxFocusCode\backups\config\`, and writes atomically.

## Settings

```json
{
  "version": 1,
  "opencode": { "executablePath": null, "launchArgs": [], "workingDirectory": null },
  "supervisor": {
    "enabled": true, "maxRestarts": 3, "initialBackoffMs": 1500,
    "maxBackoffMs": 30000, "stableWindowMs": 60000, "resumeOnRestart": true
  },
  "providers": {
    "active": null,
    "allowCrossProviderFallback": false,
    "fallbackOrder": [],
    "custom": []
  },
  "privacy": { "telemetryEnabled": false, "checkpointRetentionDays": 14, "logRetentionDays": 14, "storePromptContent": false },
  "ui": { "theme": "matte-dark", "showUsageWhenAvailable": true },
  "activeProfile": null
}
```

| Key | Meaning |
|---|---|
| `opencode.executablePath` | Explicit path to `opencode.exe`. If set but missing, launch fails instead of guessing. |
| `opencode.launchArgs` | Extra arguments always passed to OpenCode. |
| `opencode.workingDirectory` | Default project directory (otherwise the current directory, or `--cwd`). |
| `supervisor.enabled` | Autorestart after crashes. |
| `supervisor.maxRestarts` | Consecutive crash restarts before the circuit opens (0–20). |
| `supervisor.initialBackoffMs` / `maxBackoffMs` | Exponential backoff bounds; actual delay is jittered between 50–100 %. |
| `supervisor.stableWindowMs` | A run longer than this resets the restart counter. |
| `supervisor.resumeOnRestart` | Restart with OpenCode's `--continue`. |
| `providers.active` | `{ "provider": "...", "model": "..." }` passed to OpenCode as `--model provider/model`. |
| `providers.allowCrossProviderFallback` | Allow recovery to suggest a model from a *different* provider. Off by default. |
| `providers.fallbackOrder` | `["provider/model", ...]` candidates for recovery fallback. |
| `providers.custom` | OpenAI-compatible endpoints: `{ "id", "displayName", "baseUrl", "apiKeyEnv"? }`. `https` required except localhost. |
| `privacy.telemetryEnabled` | Must be `false`; there is no telemetry. |
| `privacy.checkpointRetentionDays` | Completed/interrupted checkpoints older than this are pruned by `recover prune`. |
| `privacy.logRetentionDays` | Log files older than this are deleted automatically. |
| `privacy.storePromptContent` | Reserved; prompt content is never stored in this version. |
| `ui.theme` | `matte-dark` or `plain`. |
| `ui.showUsageWhenAvailable` | Query provider usage endpoints when they exist. |
| `activeProfile` | Prompt profile applied on `launch` (override with `--profile`). |

## Environment variables

| Variable | Purpose |
|---|---|
| `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` (or `GOOGLE_GENERATIVE_AI_API_KEY`, `GOOGLE_API_KEY`) | Provider keys (take precedence over Credential Manager). |
| `PARADOX_FOCUSCODE_HOME` | Put all config and data under one directory. |
| `NO_COLOR` | Disable colors. |
| `EDITOR` / `VISUAL` | Editor for `config edit` and `profiles edit`. |
