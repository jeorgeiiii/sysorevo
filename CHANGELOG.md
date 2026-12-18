# Changelog

## 0.9.0

Cloud models no longer get stuck or stop halfway without saying so.

- **Stuck replies end.** When a cloud model sends nothing for 90 seconds, AI Coder stops waiting and moves on to the next model. If part of the reply already arrived, it offers **Continue**. Set the time with **`aiCoder.idleTimeout`** (seconds, `0` = wait forever). This works for Claude and every OpenAI-compatible provider.
- **Thinking is shown.** Reasoning models (DeepSeek V4, Grok reasoning, many on OpenRouter) used to sit silent while they thought. The chat now shows *Thinking… 12 s*, then *Thought for 12 s*. Turn on **`aiCoder.showThinking`** to also see what they thought, folded above the reply.
- **Cut-off replies are flagged.** When a reply stops at the model's length limit, the chat says so and offers **Continue**, which carries on exactly where it stopped.
- **Rate limits: wait, then retry.** When a provider asks to wait (Retry-After, or "try again in 3s") for up to 20 seconds, AI Coder waits and retries the same model once before switching.
- **"Chat too long": shorten, then retry.** When a provider says the chat is too long, AI Coder leaves out older messages (keeping your first and latest) and retries the same model before moving on.

## 0.8.0

- **Local models no longer forget the task.** Ollama's default window is about 4K tokens, and longer chats were cut from the start without any error: the instructions and your task were lost, and more was lost while the model wrote. Ollama models now go through Ollama's own API, with a window big enough for the whole chat plus the reply (8K, 16K, 32K…). It never goes over the model's maximum or the new setting **`aiCoder.ollamaMaxContext`** (default 32768).
- **Long chats keep the task.** When a chat has to be shortened, your first message and the latest exchange are kept, and the messages in between go first. The model is told some messages were left out.
- **Faster chat panel.** Replies are drawn at most once per screen frame, and words arrive in batches every 50 ms. Before, the whole reply was redrawn on every word, so long replies kept getting slower. The panel follows the reply only while you're at the bottom, so you can scroll up and read while it writes.
- **AI Coder: Performance** output panel: for each message, how long collecting context took, tokens sent, the Ollama window, time to the first word and tokens per second.

## 0.7.0

- **Every Ollama model is checked against your PC before you click.** Each row has a badge: 🟢 *Full speed* (fits your graphics card), 🟡 *Slow here* (part of it runs on the CPU) or 🔴 *Too big for this PC*. Hover a badge to see what the model needs. Downloaded models get the same badge under *Local models (categorized)*.
- **The best size for your PC.** When the size listed is too big, AI Coder reads the model's other sizes from ollama.com and suggests the biggest one that runs at full speed, e.g. 💡 *Best size for your PC: qwen3.5:4b (3.1 GB, full speed)*, with its own **Download** button. If none runs at full speed, it suggests the biggest one that runs at all. On a large GPU it suggests going bigger instead: *Your PC can run a bigger size at full speed: qwen3.5:35b*.
- **Fits my PC** filter: hides 🔴 models that have no size your PC can run.
- Model sizes are remembered for 7 days, so the list opens quickly next time.

## 0.6.0

- **Local models (categorized)** on the Models home screen: every model on this PC, from Ollama and LM Studio, grouped by company (Xiaomi MiMo, Meta Llama, Alibaba Qwen…). Each one shows where it comes from, and **● running** if it's loaded in memory right now. Click one to make it your main model or a backup. Use **↻ Refresh** after adding models outside VS Code.
- **PC check before every download.** AI Coder looks up the model's real size in Ollama's registry and compares it with this PC's RAM, graphics card video memory and free disk:
  - green ✓: fits your GPU, so it runs at full speed, and the download starts;
  - yellow ⚠: runs, but slowly, because part of it runs on the CPU (or there's no graphics card);
  - red ✖: *"Your PC doesn't have the capacity to run this model. It needs about 21 GB of memory (RAM + GPU video memory)…"*, plus what it needs and what this PC has.
  Yellow and red ask before downloading (**Download anyway** / **Cancel**).

## 0.5.0

- **Local models from every company, grouped by maker.** *Ollama (on this PC)* now suggests 25 models from 20 companies: Xiaomi MiMo (`mimo-v2.6:9b`), Meta Llama, Alibaba Qwen, Google Gemma, Microsoft Phi, Mistral, DeepSeek, OpenAI gpt-oss, NVIDIA Nemotron, IBM Granite, Z.ai GLM, Cohere Aya, Allen AI OLMo, Liquid AI and more. Each company gets its own group, and companies you already have models from come first. Models you pulled yourself go under their maker too, in Ollama and in LM Studio.
- **Download button.** Missing Ollama models have a **Download** button with live progress and **Cancel**. When a model finishes downloading, it appears in the list, ready to pick. To get a model that isn't listed, type any name from ollama.com/library and click **Download**.
- When Ollama or LM Studio isn't running, the panel says so and links to its download page. If you chat with a model that isn't downloaded yet, the error says how to download it.

## 0.4.0

- **Models in the order their own app shows them.** When you pick a model, each company's list starts with the models its own chat app offers (for example *In the Claude app*: Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.2), then its other models. The same for ChatGPT, Gemini, Grok, DeepSeek, Le Chat, Kimi, Qwen Chat and Z.ai. OpenRouter's long list is sorted the same way, company by company (*Claude: in the Claude app*, *Claude: other models*, *OpenAI: in the ChatGPT app*…), with the remaining companies after them.
- Gemini and Kimi now have suggested models, so their lists aren't empty before you enter a key.
- Includes everything from 0.3.0: Auto edit, Auto fix, Copy everywhere, fitting long chats into small models.

## 0.3.0

- **Auto edit** (switch in the chat panel): the AI writes its changes straight into your files, the way Claude does. It can change several files at once and create new ones. A card in the chat lists each changed file (+added −removed) with a **Diff** button (before ↔ after), plus **Undo all**. A change whose old code isn't found exactly once is skipped and named, never guessed. Secrets files, `.git` and paths outside the folder are never touched.
- **Auto fix** button: sends the project and VS Code's Problems, applies the AI's fixes, waits for VS Code to check the files again, and repeats (up to 3 rounds) while problems remain. **Stop** stops it at any point.
- With Auto edit on, right-click **Fix / Improve / Edit with AI** apply straight away (Ctrl+Z undoes) instead of opening the diff first.
- New commands: **AI Coder: Turn Auto Edit On/Off**, **AI Coder: Auto Fix Problems**, **AI Coder: Undo Last Auto Edit**.
- **Copy everywhere:** every chat message has a Copy button (top right, on hover), code blocks and the changed-files card too, and **Copy Chat** (title bar icon) copies the whole conversation as Markdown. The Costs screen and Check results have Copy buttons. All text in the panels can be selected and copied with Ctrl+C.
- Auto edit with small models: files attached with @ are sent without the whole project as well; the format is repeated at the end of the message; replies written as `---`/`+++`/`@@` diffs are applied too; and a tip suggests a bigger model when the chosen one holds under 16K tokens.
- A chat too long for every model in your order no longer fails: the oldest questions and answers are left out (the chat says how many), and the new message always goes.
- Auto fix with an empty Problems list (common for HTML/CSS/JS) now does one round of looking for bugs, instead of stopping.
- Tested in VS Code 1.151, VSCodium 1.143 and Cursor 1.147.

## 0.2.0

- Everything is in the sidebar, with no pop-ups: a **Models** panel under Chat for your model order, adding models step by step (with ← Back), **API keys** and **Costs** screens. Edit with AI asks in the chat box.
- **@ files:** type `@` in the chat to attach a project file. **Include project** sends the open folder's code and VS Code's Problems list.
- **⇄ Move to Other Side:** Chat and Models move between the left and right sidebars.
- Paste any API key: the provider is recognised from its format, and a key saved for the wrong provider is caught.
- Groq and Cerebras added. Every model shows what it suits (Coding, Reading docs, Writing, Math, Fast…), and the picker groups models by task.
- Models are told which model they are (no more "I'm GitHub Copilot") and that they can't run tools.
- Fixes: Haiku 5.5's long-prompt price, Claude fallback pricing, your own price for local models, selection line numbers, buttons acting on the wrong model when the settings had a broken entry, the chat emptying when the panel is moved.

## 0.1.0

First release.

- Chat panel with your own model order and automatic switching when a model hits its context, rate, credit or key limit, or is offline.
- 14 providers: OpenRouter, Anthropic, OpenAI, NVIDIA, DeepSeek, Google, Mistral, Moonshot, Z.ai, Alibaba Cloud, xAI, Ollama, LM Studio and any OpenAI-compatible API.
- Fix, Improve, Explain and Edit with AI, with a side-by-side review before anything changes.
- Per-reply, per-chat and monthly costs, with built-in Claude prices (including Haiku 5.5's long-prompt rate and server-side fallbacks), OpenRouter prices, and your own prices.
