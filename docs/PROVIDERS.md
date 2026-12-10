# Providers

Provider adapters use documented, public HTTP APIs only. They are used for **health checks, model
listing and usage display**. The actual model calls during a coding session are made by OpenCode.

| Provider | Models endpoint | Auth | Usage data | Key env var |
|---|---|---|---|---|
| OpenRouter | `GET /api/v1/models` (public) | Bearer | `GET /api/v1/key`: usage, limit, remaining (credits) | `OPENROUTER_API_KEY` |
| OpenAI | `GET /v1/models` | Bearer | Not provided by this provider | `OPENAI_API_KEY` |
| Anthropic | `GET /v1/models` | `x-api-key` + `anthropic-version` | Not provided by this provider | `ANTHROPIC_API_KEY` |
| Google Gemini | `GET /v1beta/models` | `x-goog-api-key` header (never in the URL) | Not provided by this provider | `GEMINI_API_KEY` |
| Custom (OpenAI-compatible) | `GET {baseUrl}/models` | Bearer (optional) | Not provided | your `apiKeyEnv` |

Reset times are shown only if a provider reports them. None of the above do today, so the reset is shown
as `Unknown` — it is never inferred.

## Credentials

```powershell
paradox-focuscode secrets set anthropic     # hidden prompt → Windows Credential Manager
paradox-focuscode secrets list              # shows where each key comes from, never the value
paradox-focuscode secrets remove anthropic  # removes only Paradox FocusCode's own entry
```

Environment variables override Credential Manager. OpenCode's own stored credentials are not read.

## Status values

`available` · `rate_limited` · `authentication_required` · `network_error` · `unknown` · `unsupported`

## Error classification

| Condition | Kind | Retried? |
|---|---|---|
| 429 | `rate_limited` | yes, honouring `Retry-After` |
| 429 with "insufficient quota/credit" | `billing` | no |
| 401 | `authentication` | no — re-authenticate |
| 402 | `billing` | no |
| 403 | `permission` / `policy` | no |
| 408, 5xx, 529 | `timeout` / `server` | yes |
| DNS failure | `dns` | yes |
| Connection refused/reset, TLS | `network` | yes |

## Model switching and fallback

- `models use provider/model` stores the choice in Paradox FocusCode settings and passes it to OpenCode as
  `--model`. OpenCode's own configuration is not modified. The provider must also be configured inside
  OpenCode (`opencode auth login`).
- Fallback is only considered during `recover` → **F**, only from your `providers.fallbackOrder`, and only
  after you confirm. Switching to a different provider additionally requires
  `providers.allowCrossProviderFallback: true`, and a warning explains that prompts and code context would
  go to that provider and that context limits, tool support, pricing and behaviour may differ.
