Thinking Translate translates agent reasoning blocks into your chosen target language inside the Paseo timeline. It supports incremental streaming translation while an agent is thinking, automatic skipping when reasoning is already in the target language, local persistent caching, and quick switching between translated, bilingual, and original views.

## How it works

When enabled, the plugin replaces reasoning timeline items with a collapsible translation card. While an agent streams its thoughts, completed paragraphs are translated once and cached so earlier paragraphs stay stable while the active tail updates smoothly. When you turn off Thinking Translate, it unregisters its reasoning transformer immediately so Paseo or another installed reasoning plugin (such as Vivid Activity) renders reasoning blocks again.

Translation requests run in the daemon subprocess rather than the client app. Identical concurrent requests are deduplicated, long reasoning blocks are split along paragraph boundaries, and translations are cached in memory and on disk so reopening a conversation displays cached results without repeating upstream calls.

## Setup and requirements

Requires Paseo 0.17.1 or later. Works on desktop, web, iOS, and Android clients.

Open Settings > Plugins > Thinking Translate (or run `/think-translate settings` in the composer) to configure a translation backend:

- OpenAI-compatible endpoints (default): works with OpenAI, DeepSeek, OpenRouter, SiliconFlow, Ollama, LM Studio, or any compatible proxy. Built-in presets fill the base URL and default model.
- Anthropic Messages API: sends requests to `/v1/messages` with `x-api-key`.
- Google Gemini API: sends streaming requests to the Gemini API with `x-goog-api-key`.
- Google Translate (free): uses the unofficial Google Translate endpoint with no API key required for quick testing.

API keys are stored only on the daemon machine in a local file with owner-only permissions (`~/.paseo/plugin-data/paseo-thinking-translate/secrets.json`), or read from a daemon environment variable you specify (such as `OPENAI_API_KEY`). Raw keys are never saved in shared plugin settings, returned to clients, or printed to logs. Local endpoints such as `http://127.0.0.1:11434/v1` do not require an API key.

## Capabilities and settings

- Enable thinking translation: turns reasoning takeover on or off immediately across connected clients.
- Translation mode: choose automatic translation or manual per-block translation.
- Target language: Simplified Chinese, Traditional Chinese, English, Japanese, Korean, French, German, and Spanish.
- Skip same language: skips upstream calls when the reasoning text (ignoring code blocks and paths) is already in the target language.
- Stream while thinking: translates completed paragraphs and debounced streaming updates while the agent is still thinking.
- Display mode: choose translated, bilingual, or original as the default view, and override per card at any time.
- Collapse behavior: configure whether cards start collapsed and whether streaming thoughts auto-expand.
- Quick controls: toggle translation from the optional composer switch, the Command Center, or the `/think-translate` slash command.
- Cache management: view memory and disk cache statistics and clear cached translations from settings.

## Data handling and limits

When translation runs, the plugin sends the reasoning text (and, during streaming, a short preceding context hint) from the daemon to the translation endpoint you configured. Cached translations are stored locally on the daemon host under `~/.paseo/plugin-data/paseo-thinking-translate/cache.json`.

Only reasoning timeline items are transformed; user prompts, assistant replies, and tool calls are not modified. Because Paseo resolves timeline transformers on a first-match basis, keeping Thinking Translate enabled takes precedence over lower-ordered reasoning transformers until you toggle it off.
