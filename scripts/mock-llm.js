// A fake OpenAI-compatible model server for trying the extension for free.
// Run: npm run mock   (listens on http://localhost:8787/v1)
//
// Models it pretends to have:
//   fake-ok        always answers (streams word by word, includes a code block)
//   fake-limit     always fails with 429 "rate limit / token limit reached"
//   fake-credit    always fails with 402 "insufficient credits"
//   fake-small     answers short chats; once the chat is over ~800 characters it
//                  fails with "maximum context length exceeded"
//   fake-slow      answers very slowly, to try the Stop button

const http = require('http');

const PORT = Number(process.env.PORT || 8787);
const MODELS = [
  { id: 'fake-ok', context_length: 200000 },
  { id: 'fake-limit', context_length: 200000 },
  { id: 'fake-credit', context_length: 200000 },
  { id: 'fake-small' }, // no published limit: the extension finds out from the error
  { id: 'fake-slow', context_length: 200000 },
  { id: 'fake-echo', context_length: 200000 }, // replies with exactly what it was sent (for tests)
  { id: 'fake-diff', context_length: 4096 }, // Auto edit in unified-diff format; small, like allam-2-7b
  { id: 'fake-tiny', context_length: 2300 }, // like fake-diff but tinier: a few exchanges fill it
];

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Pretend fix: turns "a - b" into "a + b", "==" into "===", "var" into "let", and adds a comment.
function editReply(code, model) {
  const indent = /^[ \t]*/.exec(code)[0];
  const fixed = code
    .replace(/(\w+)\s-\s(\w+)/g, '$1 + $2')
    .replace(/([^=!])==([^=])/g, '$1===$2')
    .replace(/\bvar\b/g, 'let');
  return (
    '```\n' + `${indent}// edited by ${model} (fake)\n` + fixed + '\n```\n\n' +
    '- Replaced `-` with `+`, `==` with `===` and `var` with `let` where found.\n- Added a comment at the top.'
  );
}

// Pretend Auto edit: for every file in the message ("--- path ---" + code block), fix the
// lines with "a - b", "==" or "var" as SEARCH/REPLACE blocks.
function autoEditReply(last, model) {
  const out = [];
  for (const m of last.matchAll(/^--- (.+?) ---\n(`{3,})[^\n]*\n([\s\S]*?)\n\2/gm)) {
    const [, file, , code] = m;
    const blocks = [];
    for (const line of code.split('\n')) {
      const fixed = line.replace(/(\w+)\s-\s(\w+)/g, '$1 + $2').replace(/([^=!])==([^=])/g, '$1===$2').replace(/\bvar\b/g, 'let');
      if (fixed === line) continue;
      // fake-diff answers in unified-diff format, as many real models do.
      blocks.push((model === 'fake-diff' || model === 'fake-tiny')
        ? '@@ -1 +1 @@\n-' + line + '\n+' + fixed
        : '```\n<<<<<<< SEARCH\n' + line + '\n=======\n' + fixed + '\n>>>>>>> REPLACE\n```');
    }
    if (blocks.length && (model === 'fake-diff' || model === 'fake-tiny')) out.push('```diff\n--- a/' + file + '\n+++ b/' + file + '\n' + blocks.join('\n') + '\n```');
    else if (blocks.length) out.push(`FILE: ${file}\n${blocks.join('\n')}`);
  }
  return out.length
    ? `I'm ${model} (fake). Fixing \`-\` → \`+\`, \`==\` → \`===\` and \`var\` → \`let\`.\n\n${out.join('\n\n')}`
    : `I'm ${model} (fake). I found nothing to change.`;
}

http
  .createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      return json(res, 200, { data: MODELS });
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      return json(res, 404, { error: { message: 'Not found' } });
    }
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', async () => {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return json(res, 400, { error: { message: 'Invalid JSON' } });
      }
      const { model, messages = [] } = body;
      const chars = messages.reduce((n, m) => n + String(m.content || '').length, 0);
      const last = String(messages[messages.length - 1]?.content || '');
      console.log(`${new Date().toLocaleTimeString()}  ${model}  (${messages.length} messages, ${chars} chars)`);

      if (!MODELS.some((m) => m.id === model)) {
        return json(res, 404, { error: { message: `Model ${model} not found` } });
      }
      if (model === 'fake-limit') {
        return json(res, 429, { error: { message: 'Rate limit reached: tokens per day limit for fake-limit' } });
      }
      if (model === 'fake-credit') {
        return json(res, 402, { error: { message: 'Insufficient credits. Add more to keep using fake-credit.' } });
      }
      if (model === 'fake-small' && chars > 800) {
        return json(res, 400, {
          error: { message: `This model's maximum context length is 800 characters, but the chat has ${chars}.` },
        });
      }

      // An editor request (Fix / Improve / Edit with AI): send the selected code back, "fixed".
      const sel = /SELECTED code to replace:\n(`{3,})[^\n]*\n([\s\S]*?)\n\1/.exec(last);
      // Auto edit (chat): SEARCH/REPLACE blocks for each sent file with "a - b", "==" or "var".
      const auto = !sel && messages.some((m) => m.role === 'system' && /AUTO EDIT IS ON/.test(m.content)) ? autoEditReply(last, model) : '';
      // The questions "Check models" asks, answered as a real model would.
      const codeWord = /code word ([A-Z-]+)/.exec(messages.map((m) => String(m.content || '')).join('\n'));
      const checkReply = /Reply with just the word PONG/.test(last)
        ? 'PONG'
        : /What was the code word/.test(last) && codeWord
        ? codeWord[1]
        : /Remember the code word/.test(last)
        ? 'OK'
        : '';
      const reply = checkReply && model !== 'fake-echo'
        ? checkReply
        : model === 'fake-echo'
        ? 'SYSTEM:\n' + messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n') + '\nLAST:\n' + last
        : sel
        ? editReply(sel[2], model)
        : auto
        ? auto
        : `Hi! I am **${model}**. You said: "${last.slice(0, 80)}${last.length > 80 ? '…' : ''}"\n\n` +
        `This chat has ${messages.length} messages (${chars} characters). Here is some code to test the Copy button:\n\n` +
        '```js\nfunction add(a, b) {\n  return a + b;\n}\n```\n\nDone.';

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const delay = model === 'fake-slow' ? 400 : 25;
      let closed = false;
      // The response closing early means the client pressed Stop. (Not req's 'close':
      // newer Node fires that as soon as the request body has been read.)
      res.on('close', () => (closed = !res.writableEnded));
      // fake-echo can be a whole project long: send it in big pieces, without pauses.
      const pieces = model === 'fake-echo' ? reply.match(/[\s\S]{1,4000}/g) || [''] : reply.split(/(?<= )/);
      for (const word of pieces) {
        if (closed) return;
        if (model === 'fake-echo') {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: word } }] })}\n\n`);
          continue;
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: word } }] })}\n\n`);
        await sleep(delay);
      }
      if (body.stream_options?.include_usage) {
        // Token counts, like OpenAI/OpenRouter send them: a last chunk with no choices.
        const usage = { prompt_tokens: Math.ceil(chars / 4), completion_tokens: Math.ceil(reply.length / 4) };
        res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    });
  })
  .listen(PORT, '127.0.0.1', () => {
    console.log(`Fake model server on http://localhost:${PORT}/v1`);
    console.log('Models: ' + MODELS.map((m) => m.id).join(', '));
  });
