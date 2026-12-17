# AI Coder

Chat with open or closed AI models inside VS Code: Claude, GPT, DeepSeek, Qwen, Kimi, GLM, Gemini, Grok, Nemotron, Phi, Groq, Cerebras, or any model on your own PC through Ollama or LM Studio. Put them in order, and when one hits its limit AI Coder moves on to the next by itself.

## Features

- **Auto edit.** Tick *Auto edit* in the chat panel and describe a change: the AI edits your files directly (several files at once, new files too). The chat lists each changed file with a **Diff** button and **Undo all**. Changes whose old code can't be found exactly once are skipped and listed, never guessed. Secrets files, `.git` and anything outside the open folder are never changed. While it's on, *Include project* is always on, so the AI sees the files it changes.
- **Auto fix.** Click **Auto fix** in the chat panel: the AI fixes everything in VS Code's Problems list, then AI Coder checks again and repeats while problems remain (up to 3 rounds). **Stop** stops it.

- **@ files.** Type `@` in the chat box to pick a file from your project (↑ ↓, Enter or Tab). Its contents go with the message and stay in the chat for follow-ups. Secrets (`.env`, keys), dependencies, binary files and files over 100 KB are never attached.
- **Include project.** Tick it to send the open folder's code files and VS Code's Problems list, sized to fit the model (dependencies, build output, `.gitignore`d files and secrets are skipped).
- **Left or right.** The ⇄ button in the Chat panel's title bar (or **AI Coder: Move to Other Side**) moves Chat and Models between the left and right sidebars.
- **Chat panel** in the Activity Bar. Ticking *Include selection* sends the code you've selected with your question. Code blocks have a Copy button.
- **Auto switch.** When a model can't take a request because the chat is too long for it, it hit a rate or token limit, you're out of credit, the key is missing, or it's offline, the next model in your order answers instead. The chat shows a note saying why it switched.
- **Models in their app's order.** Each company's list starts with the models its own chat app offers (Claude app, ChatGPT, Gemini, Grok, DeepSeek, Le Chat, Kimi, Qwen Chat, Z.ai), then its other models. On OpenRouter, the list is sorted that way company by company.
- **Models sorted by task.** The model picker groups suggestions under *Best for coding*, *Best for reading docs* and *Best for writing*. Every model shows what it suits, for example `claude-opus-5-5 (Coding, Writing, Reasoning, Agents, Long context, Vision)`, and the chat panel's dropdown shows the same tags. Other categories are Math, Fast, Cheap, Private (runs on your PC) and Free. Type a category in the picker to filter. Models AI Coder doesn't know get tags guessed from their name.
- **Fix, Improve, Explain, Edit with AI** from the editor's right-click menu (*AI Coder*), or `Ctrl+Alt+E` for Edit. Edit with AI asks what to change in the chat panel's input box (Enter to send, Esc or Cancel to stop). Changes open side by side first. The file only changes when you press **Apply** (`Ctrl+Alt+Enter`), and Ctrl+Z undoes it.
- **Costs.** Each reply shows its tokens and price, the panel shows *This chat* and *Month*, and the status bar shows this month's total. Click either one, or **💲 Costs** in the Models panel, for the **Costs** screen in the sidebar: spending by model, each model's price, and a reset button. Prices are built in for Claude, read from OpenRouter, and free for models on your PC. For other providers, click **Set my price** there. `≈` means the provider sent no token counts, so the numbers are estimated. `+?` means some replies had no known price.
- **Paste any key.** Run **AI Coder: Paste API Key**, or pick *Paste an API key…* in the panel's dropdown. AI Coder works out the provider from the key's format (Anthropic, OpenRouter, Groq, Cerebras, NVIDIA, xAI, Google, OpenAI, Z.ai), then helps you pick a model. If a key is saved for the wrong provider, for example a Groq key saved as OpenAI, it isn't sent. The chat offers a button that moves it to the right provider instead.
- **Keys stay private.** API keys are kept in VS Code's secure storage, never in settings. Files that look like secrets (`.env`, `*.pem`, `*.key`, `id_rsa`, `credentials.json`) are never sent.

## Getting started

1. Install: **Extensions → ⋯ → Install from VSIX…** and pick `ai-coder.vsix`, or run `code --install-extension ai-coder.vsix`.
2. Open the **AI Coder** sidebar and its **Models** panel (or run **AI Coder: Set Up Models**). Click **+ Add your main model**, choose a provider, paste its API key (there's a link to the page where you get one), and pick a model. Add backups the same way. **← Back** returns to the previous step, and ↑ ↓ ✕ reorder or remove models.
3. Open the **AI Coder** panel and ask something.

**Free and private option:** install [Ollama](https://ollama.com) and choose *Ollama (on this PC)* in step 2. Models are grouped by company (Xiaomi MiMo, Meta Llama, Qwen, Gemma, Phi, Mistral, DeepSeek, gpt-oss, Nemotron, Granite, GLM…). Click **Download** next to one, or type any name from ollama.com/library. Every model shows a badge for your PC (🟢 full speed, 🟡 slow, 🔴 too big), with a suggested size that fits (e.g. *qwen3.5:4b* instead of *9b* on a 6 GB GPU) and a **Fits my PC** filter. Before downloading, AI Coder checks your RAM, GPU and disk again and warns in red if they're not enough. Every model on your PC is listed under **Local models (categorized)** on the Models screen. No key is needed. For long chats, give Ollama more context with `setx OLLAMA_CONTEXT_LENGTH 32768`, then restart it.

**Claude:** this needs an Anthropic API key from platform.claude.com. A Claude Pro or Max plan doesn't work here.

## Commands

| Command | What it does |
|---|---|
| AI Coder: Set Up Models | Guided setup of your main model and backups |
| AI Coder: Add Model | Add one more model to the end of your order |
| AI Coder: Edit Model Order | Open the `aiCoder.models` setting |
| AI Coder: Paste API Key | Paste any key: the provider is recognised for you |
| AI Coder: Set API Key / Remove API Key / Open Key Page | The **API keys** screen in the sidebar: save, replace or remove keys |
| AI Coder: Turn Auto Edit On/Off | Same as the *Auto edit* switch in the chat panel |
| AI Coder: Auto Fix Problems | Same as the **Auto fix** button: fix VS Code's Problems automatically |
| AI Coder: Undo Last Auto Edit | Put back the files from the latest Auto edit change |
| AI Coder: Show Costs / Set Model Price | The **Costs** screen in the sidebar: spending this month, and your own prices |

Everything opens in the AI Coder sidebar, not in pop-ups.
| AI Coder: New Chat | Start again (also resets which models were too small) |

## Settings

- `aiCoder.models`: your model order. The first model is the main one and the rest are backups.
- `aiCoder.autoSwitch`: move to the next model when one hits its limit (on by default).
- `aiCoder.systemPrompt`: instructions sent at the start of every chat.
- `aiCoder.browser`: open key pages in your default browser or in Chrome.

## Good to know

- AI Coder never switches models halfway through a reply. Once text has appeared, a failure is shown as an error instead, so you don't get the start of the answer twice.
- Costs are kept on this computer only and start again each month. Built-in prices are list prices from December 2026. Check your provider's bill for the real figure.
- Claude Opus 5.5, Sonnet 5.5 and Fable 5.x use Anthropic's server-side fallback. If Claude declines a request for safety reasons, Anthropic may answer with another Claude model, and the reply's cost line says so.

## Development

```
npm install
npm test          # unit tests (plain Node)
npm run itest     # integration tests in a real VS Code, against a fake model server
npm run live      # checks against real providers, using keys from environment variables
npm run package   # builds ai-coder.vsix
npm run mock      # fake model server on http://localhost:8787/v1, for trying the extension for free
```
