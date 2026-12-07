# Paseo Thinking Translate

A Paseo plugin (`>=0.17.1`) that translates agent reasoning (`thought` / `reasoning`) blocks into your chosen target language across desktop, web, iOS, and Android.

## Features

- **Stable paragraph translation**: Translates settled paragraphs once and commits completed translations cleanly without token-by-token jitter or mid-paragraph rewrites (`paragraph` default, plus `complete` and `live` modes).
- **Zero-cost collapsed state**: Collapsed reasoning blocks never fire upstream API requests by default; they perform a silent local cache lookup and translate on demand when expanded.
- **Multi-provider daemon backend**: Supports OpenAI-compatible APIs (OpenAI, DeepSeek, OpenRouter, SiliconFlow with adapted `tencent/Hunyuan-MT-7B` prompt formatting, Ollama, LM Studio), Anthropic, Google Gemini, and an unofficial free Google Translate GTX endpoint.
- **Azure Translator F0 preset**. Select Azure Translator (Free 2M) in plugin settings, configure a resource key, and use `global` for a global resource or its Azure region code for a regional resource. Microsoft’s [F0 pricing](https://azure.microsoft.com/en-us/pricing/details/translator/) includes 2 million characters per month.
- **Smart language detection**: Strips fenced code blocks, inline code, URLs, and file paths before checking whether the prose is already in your target language.
- **Two-tier caching & coalescing**: 500-entry in-memory LRU + 1,000-entry atomic disk cache (`0600`), in-flight request coalescing, concurrency limiting, and exponential backoff retries.
- **Private destination-bound credentials**: API keys are stored daemon-side in `~/.paseo/plugin-data/paseo-thinking-translate/secrets.json` (`0600`) strictly keyed per provider + normalized endpoint, and daemon environment variables (such as `OPENAI_API_KEY` for the default `https://api.openai.com/v1` endpoint) are bound to their approved destination. Unsaved destinations never receive existing stored keys or daemon environment credentials during connection tests. Raw keys are never written to shared plugin settings or logs.
- **Vivid Activity integration**: Respects Vivid Activity turn folding and thinking expansion preferences, and seamlessly integrates into Vivid Activity's `paseo.vividActivity.reasoningBodySlot.v1` slot to preserve native headers, timers, and numbered step rails.
- **Cross-platform & bilingual**: 100% React Native UI primitives using Paseo theme tokens and native `en` / `zh-CN` translations.

## Installation

Install directly from GitHub:

```bash
paseo plugin add git:kogekiplay/paseo-thinking-translate
```

Or install from a local clone:

```bash
git clone https://github.com/kogekiplay/paseo-thinking-translate.git
paseo plugin install /absolute/path/to/paseo-thinking-translate
```

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
