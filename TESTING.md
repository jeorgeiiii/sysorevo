# AI Coder 0.4.0: setup and test guide

AI Coder is a VS Code extension for chatting with AI models about your code. It can use Claude, GPT, NVIDIA Nemotron, Groq, DeepSeek, Ollama and others. When one model hits its limit, it switches to the next. AI Coder itself is free; the only costs are your AI provider's own charges.

## 1. Install (2 minutes)

1. You need **VS Code 1.90 or newer** (*Help → About*).
2. Open the **Extensions** view (`Ctrl+Shift+X`), click **⋯** at its top right, then **Install from VSIX…**, and pick `ai-coder-0.4.0.vsix`.
   Or, in a terminal: `code --install-extension ai-coder-0.4.0.vsix`
3. Reload VS Code if it asks (`Ctrl+Shift+P` → **Developer: Reload Window**).
4. A **chat-bubble icon** appears in the left Activity Bar. Click it to open the **AI Coder** sidebar, which has **Chat** at the top and **Models** below.

## 2. Add a model (3 minutes)

You need an API key from one provider. Any of these works:

| Provider | Where to get a key | Cost |
|---|---|---|
| NVIDIA (build.nvidia.com) | build.nvidia.com → sign in → **Get API Key** (it starts with `nvapi-`) | free trial credits |
| Groq | console.groq.com/keys (starts with `gsk_`) | free tier |
| OpenRouter | openrouter.ai/keys (starts with `sk-or-`) | pay per use, many models |
| Anthropic (Claude) | platform.claude.com → API keys (starts with `sk-ant-`). A Claude Pro plan does **not** work | pay per use |
| Ollama (no key) | install from ollama.com, then run `ollama pull phi4-mini` | free, runs on your PC |

Then, in the **Models** panel:

1. **Quickest:** paste the key into **Paste any API key…** and click **Check**. AI Coder recognises the provider. Click **Use it for …**, pick a model from the list (grouped by *Best for coding / reading docs / writing*), then click **Use as my main model**.
2. **Or:** click **+ Add your main model**, choose the provider, paste the key into the box, and pick a model.
3. Optional: add a second model as a backup. If the first hits a limit, AI Coder switches to it automatically.

Keys are stored in VS Code's secure storage, never in settings files, and never shown again.

## 3. Try it (15 minutes)

Open a project folder (**File → Open Folder…**), then try each of these. Note what happened and anything confusing.

1. **Ask.** In Chat, ask a question about your code with some code selected (*Include selection* is ticked).
2. **@ a file.** Type `@` in the chat box, pick a file from the list (↑ ↓, Enter), and ask something about it.
3. **Whole project.** Tick **Include project** and ask "find the errors in this project". A line under your question says how many files were sent.
4. **Fix.** Select a function, then right-click → **AI Coder → Fix**. Look at the side-by-side change, click **Apply**, then undo with `Ctrl+Z`.
5. **Edit with AI.** Select code and press `Ctrl+Alt+E`. The chat box asks what to change. Type it and press Enter, or press Cancel.
6. **Costs.** Click **💲 Costs** in the Models panel, or the cost in the status bar at the bottom right. See the spending per model, and set a price for a model that says "price unknown".
7. **Keys.** Click **🔑 Keys** in the Models panel. Try **Replace**, then **Remove** (it asks for a second click).
8. **Other side.** Click **⇄** in the Chat panel's title bar. The panels move to the right sidebar; click it again to bring them back.
9. **Stop.** Ask for something long ("write a 500-word story") and click **Stop** partway.
10. **Secrets.** Create a file named `.env` containing `KEY=123`, then type `@.env` in a question. It should say it was not attached (secret).
11. **Auto edit.** Tick **Auto edit** in the chat panel and ask "add a comment at the top of every function in @yourfile". The file changes by itself, and a card lists it. Click **Diff** to see before ↔ after, then **Undo all**.
12. **Auto fix.** Make a file with an error VS Code underlines in red, then click **Auto fix**. The AI fixes it, and the chat says "all problems fixed ✓" (or how many are left after 3 rounds).

## 4. Feedback

- Which task was hardest, and why?
- Anything unexpected: an error, a model switch you didn't expect, a cost that looked wrong?
- Any unclear wording on buttons, messages or settings?
- What's missing that would make you use it every day?
- Your OS, VS Code version, and the provider(s) and model(s) you used.

If something went wrong, a screenshot helps, as do the messages in *Help → Toggle Developer Tools → Console*. **Please don't send your API key.**

## Good to know

- AI Coder only sends what you give it: the selection, `@` files, or the project when *Include project* is ticked. `.env` files, keys, `node_modules` and binary files are never sent.
- Costs are counted on your computer only and start again each month. Your provider's bill is the exact figure.
- To remove AI Coder: Extensions view → AI Coder → **Uninstall**.
