# Choosing an AI provider

OmniLink works without AI. Connect a provider to get better tags, link summaries, Ask, topic clusters and search by meaning.

## Which one?

| Provider | Needs | Good for | Tested with a real account |
| --- | --- | --- | --- |
| [Google Gemini](#google-gemini) | API key; has a free tier | One key for everything, including search by meaning | Yes, December 2026 |
| [Anthropic Claude](#anthropic-claude) | API key | Fast, low-cost answers. Needs a second provider for search by meaning | Yes, December 2026 |
| [OpenAI](#openai) | API key | One key for everything, including search by meaning | Yes, December 2026 |
| [OpenRouter](#openrouter) | API key | Many models through one account | Not yet |
| [Ollama](#ollama) | A computer that can run the models | Keeping everything on your own hardware | Not yet |

"Not yet" means the requests are covered by automated tests, but nobody has confirmed them against the live service. Please [report](https://github.com/vivekmaru/omnilink-ai/issues) what you find.

Providers charge for use and set their own data policies. OmniLink sends them link titles, addresses, notes, summaries and article text. With Ollama, that text goes only to your Ollama server.

## How it works

1. **Put the key in `.env`** and restart OmniLink. Restart MCP clients such as Claude Desktop too. Keys are never entered in the app.
2. **Open Settings > AI models** and choose the provider.
3. **Select Test models**, then **Save changes**. Changes apply without a restart.

Each provider below lists its default models. Leave a model blank to use the default.

| Job in Settings | Variable | Used for |
| --- | --- | --- |
| Tags and RSS summaries | `OMNILINK_AI_MODEL_FAST` | Frequent, small tasks |
| Link summaries | `OMNILINK_AI_MODEL_STANDARD` | Saving and summarizing links |
| Ask and topic clusters | `OMNILINK_AI_MODEL_REASONING` | Harder questions |
| Search by meaning | `OMNILINK_EMBEDDING_MODEL` | Finding links by topic, not only by exact words |

You can set everything in `.env` instead of the app. A variable set there wins, and the app shows that field as locked. **On a server with sign-in (`OMNILINK_MODE=multi-user`), use `.env`:** the settings screen is only for single-user installs.

## Google Gemini

Create a key in [Google AI Studio](https://aistudio.google.com/apikey).

```dotenv
GEMINI_API_KEY="your-key"
```

A Gemini key on its own selects Google, so there is nothing else to choose. On the free tier, Google may use what you send to improve its products; see its [pricing page](https://ai.google.dev/gemini-api/docs/pricing).

Defaults: `gemini-3.1-flash-lite` for tags, `gemini-3.5-flash-lite` for summaries, `gemini-helium` for Ask (after 30 seconds it falls back to Flash-Lite), and `gemini-embedding-001` for search.

## Anthropic Claude

Create a key in the [Claude Console](https://platform.claude.com/settings/keys). A Claude app subscription and API use are billed separately.

```dotenv
ANTHROPIC_API_KEY="your-key"
OMNILINK_AI_PROVIDER="anthropic"
```

Defaults: `claude-haiku-5-5` for tags and summaries, `claude-sonnet-5-6` for Ask.

Anthropic has no models for search by meaning. Pair it with a provider that does, and add that provider's key:

```dotenv
OMNILINK_EMBEDDING_MODEL="google:gemini-embedding-001"
```

Without one, search matches keywords only.

## OpenAI

Create a key on the [OpenAI platform](https://platform.openai.com/api-keys). A ChatGPT subscription and API use are billed separately.

```dotenv
OPENAI_API_KEY="your-key"
OMNILINK_AI_PROVIDER="openai"
```

Defaults: `gpt-6-luna` for tags and summaries, `gpt-6.2-sol` for Ask, and `text-embedding-3-small` for search.

## OpenRouter

Create a key in [OpenRouter](https://openrouter.ai/settings/keys). There are no default models, so choose from its [model list](https://openrouter.ai/models) and copy each ID exactly. OpenRouter's IDs can differ from the provider's own: Claude Haiku is `anthropic/claude-haiku-5.5` there.

```dotenv
OPENROUTER_API_KEY="your-key"
OMNILINK_AI_PROVIDER="openrouter"
OMNILINK_AI_MODEL="anthropic/claude-haiku-5.5"
OMNILINK_EMBEDDING_MODEL="openrouter:openai/text-embedding-3-small"
```

`OMNILINK_AI_MODEL` sets every job at once. Use the variables in the table above for different models.

## Ollama

1. Install [Ollama](https://ollama.com/download) and download a chat model and an embedding model. Choose a chat model from [its library](https://ollama.com/library) that fits your computer's memory.

   ```bash
   ollama pull your-chat-model
   ollama pull embeddinggemma
   ```

2. Tell OmniLink which ones to use. Copy the names from `ollama list`.

   ```dotenv
   OMNILINK_AI_PROVIDER="ollama"
   OMNILINK_AI_MODEL="your-chat-model"
   OMNILINK_EMBEDDING_MODEL="ollama:embeddinggemma"
   ```

Two limits to know about:

- **Speed:** OmniLink waits 30 seconds for tags and summaries and 60 for Ask, including the time Ollama needs to load the model. If a model is slower than that on your computer, choose a smaller one.
- **Memory for long articles:** Ollama gives models a small context by default on computers with less than 24 GB of video memory. If answers ignore part of an article, raise `OLLAMA_CONTEXT_LENGTH` in [Ollama's settings](https://docs.ollama.com/context-length).

### When Ollama is somewhere else

`OLLAMA_BASE_URL` defaults to `http://127.0.0.1:11434/v1`. Inside a container that means the container itself, so set it if OmniLink runs in Docker or Ollama runs on another computer:

| OmniLink runs in | Ollama runs on | `OLLAMA_BASE_URL` |
| --- | --- | --- |
| Docker Desktop (Mac or Windows) | the same computer | `http://host.docker.internal:11434/v1` |
| Docker on Linux or Unraid | the same or another computer | `http://<that computer's LAN address>:11434/v1` |
| Docker | another container on the same Docker network | `http://<container name>:11434/v1` |

Ollama only accepts connections from its own computer by default. For the second row, set [`OLLAMA_HOST=0.0.0.0:11434`](https://docs.ollama.com/faq#how-do-i-configure-ollama-server). Ollama has no password, so only do this on a network you trust.

## Changing the search model

Each model describes text in its own way, so switching means indexing every link again. Settings tells you how many links that is and shows progress. Until a link is done, search still finds it by keyword. Turning search by meaning off keeps the existing index.

## Turning AI off

Choose **None** in Settings, or set `OMNILINK_AI_PROVIDER="none"`. Tags and summaries then use simple rules, and search matches keywords.

## Troubleshooting

**Settings > AI models > Test models** shows what is wrong with each model. If you run OmniLink from a clone, `npm run check:ai` tests every AI feature in more detail. It is not included in the Docker image.

| Message or symptom | What to do |
| --- | --- |
| Provider shows "(needs a key)" | The key is not in the server's environment. Check `.env`, then restart. With Docker, run `docker compose up -d` again; a plain `restart` does not reread `.env`. |
| "The provider rejected the key (401)" | The key is wrong, expired or from another service. |
| "Rate limit or credit is used up (429)" | Check billing and limits in the provider's console. |
| "The provider doesn't have this model (404)" | Copy the model ID again. For Ollama, run `ollama list`. |
| "Couldn't connect to the provider" | For Ollama, check that it is running and see the address table above. |
| "No answer within the time limit" | The provider is busy or the model is slow. Try again or choose a faster model. |
| A field is locked | A variable on the server sets it. Remove the variable to choose in the app. |
| MCP answers without AI | Give the MCP process the same `.env` values and restart the client. |
