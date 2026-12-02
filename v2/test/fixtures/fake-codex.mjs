// Stand-in for `codex exec --json ... -o FILE`: reads the prompt from stdin, prints JSONL events, writes the last message.
import fs from 'node:fs';
import path from 'node:path';
import { patchResponse } from './fake-patch-response.mjs';
const args = process.argv.slice(2);
const out = args[args.indexOf('-o') + 1], cd = args[args.indexOf('-C') + 1];
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { prompt += chunk; });
process.stdin.on('end', () => {
  const event = value => process.stdout.write(JSON.stringify(value) + '\n');
  event({ type: 'thread.started', thread_id: 't1' });
  event({ type: 'turn.started' });
  if (prompt.includes('LIMIT')) { event({ type: 'error', message: "You've hit your usage limit. Try again later." }); event({ type: 'turn.failed', error: { message: 'usage limit' } }); process.exit(1); }
  if (prompt.includes('SLEEP')) { setTimeout(() => {}, 60000); return; }
  if (prompt.includes('MODEL-RECEIPT')) {
    const requested = args[args.indexOf('-m') + 1];
    if (!process.env.RUST_LOG?.includes('tungstenite::protocol=trace') || !args.includes('otel.exporter="none"'))
      throw new Error('receipt observation must be isolated from exporters');
    if (!prompt.includes('REROUTED') && !prompt.includes('UNREPORTED')) {
      const frame = JSON.stringify({ type: 'response.completed', response: {
        id: 'resp_fixture', model: requested, reasoning: { effort: prompt.includes('WRONG-EFFORT') ? 'ultra' : 'medium' }, output: 'private fixture trace content',
      } });
      process.stderr.write('2026-11-27T02:00:00.123Z TRACE session_loop{thread_id=t1}: tungstenite::protocol: Received message ' + frame.slice(0, 43));
      process.stderr.write(frame.slice(43) + '\n');
    }
    // A created response is not proof of what completed.
    process.stderr.write('2026-11-27T02:00:00.200Z TRACE tungstenite::protocol: Received message {"type":"response.created","response":{"id":"resp_other","model":"gpt-5.1"}}\n');
    if (prompt.includes('REROUTED') || prompt.includes('CONFLICTING')) {
      process.stderr.write(`2026-11-27T02:00:00.456Z  WARN codex_core::session: server reported model gpt-5.2 while requested model was ${requested}\n`);
    }
    // Neither a thread's configured model nor model-like text in an answer proves what ran.
    event({ type: 'thread.started', thread_id: 't1', model: requested });
  }
  const patch = patchResponse(prompt);
  if (patch && (!args.includes('features.shell_tool=false') || !args.includes('read-only') || !cd.includes('ac-patch-worker-')))
    throw new Error('patch worker was not launched read-only with shell tools disabled in external scratch');
  if (!patch && prompt.includes('EDIT')) fs.writeFileSync(path.join(cd, 'codex-edit.txt'), 'changed by codex\n');
  const review = prompt.includes('@request\nReview task ') ? 'Reviewed the fixture.\n@air1\n#0 chk verdict=ok "Verified edit evidence"' : null;
  const receiptReply = prompt.includes('MODEL-RECEIPT') ? 'Recommendation: use Alpha.\n@air1\n#0 chk verdict=ok p=1 "Alpha"' : null;
  const reply = patch ?? review ?? receiptReply ?? (prompt.includes('ARGS') ? JSON.stringify({ args, cwd: process.cwd(), apiKey: !!process.env.OPENAI_API_KEY || !!process.env.CODEX_API_KEY }) : 'codex: ' + prompt.trim());
  fs.writeFileSync(out, reply);
  event({ type: 'item.completed', item: { type: 'agent_message', text: reply } });
  event({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
});
