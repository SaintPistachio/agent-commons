/** The Codex 0.172 exec JSON stream discards the provider's model. Observe the
 * provider's terminal response in the CLI's own transport log before it does so.
 * Trace frames may contain private data. Keep only model and effort in memory,
 * never forward any of these raw stderr bytes to the job log. */
import type { Json } from '../store.ts';

const LOG_PREFIX = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z +(INFO|WARN|TRACE) /;
const HEADER_MODEL = /(?:^|: )codex_core::session: server reported model ([a-zA-Z0-9_.-]{1,128}) (?:\(matches requested model\)|while requested model was [a-zA-Z0-9_.-]{1,128})$/;
const INBOUND = /(?:^|: )(?:tungstenite::protocol: Received message |codex_api::sse::responses: SSE event: )(?=\{)/;
const MODEL = /^[a-zA-Z0-9_.-]{1,128}$/;
const EFFORT = /^(?:none|minimal|low|medium|high|xhigh|max|ultra)$/;
const MAX_LINE = 512 * 1024;

export function codexReceipt() {
  const models = new Set<string>();
  const efforts = new Set<string>();
  let body = false;
  let parts: Buffer[] = [], bytes = 0;
  const read = (line: string) => {
    const prefix = LOG_PREFIX.exec(line);
    if (!prefix) return;
    const message = line.slice(prefix[0].length).trimEnd();
    if (prefix[1] !== 'TRACE') {
      const model = HEADER_MODEL.exec(message)?.[1];
      if (model) models.add(model);
      return;
    }
    const frame = INBOUND.exec(message);
    if (!frame) return;
    let event: Json;
    try { event = JSON.parse(message.slice(frame.index + frame[0].length)); }
    catch { return; }
    if (event?.type !== 'response.completed' || typeof event.response?.id !== 'string' || !event.response.id) return;
    const model = event.response.model;
    if (typeof model !== 'string' || !MODEL.test(model)) return;
    models.add(model);
    body = true;
    const effort = event.response.reasoning?.effort;
    if (typeof effort === 'string' && EFFORT.test(effort)) efforts.add(effort);
  };
  return {
    env: { RUST_LOG: 'error,codex_core::session=info,tungstenite::protocol=trace,codex_api::sse::responses=trace' },
    observeStderr(chunk: Buffer) {
      for (let start = 0; start < chunk.length;) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        bytes += end - start;
        if (bytes <= MAX_LINE) parts.push(chunk.subarray(start, end));
        if (newline < 0) break;
        if (bytes <= MAX_LINE) read(Buffer.concat(parts, bytes).toString('utf8'));
        parts = [];
        bytes = 0;
        start = end + 1;
      }
    },
    verified() {
      if (models.size !== 1) return;
      return { model: [...models][0], source: body ? 'codex-provider-response' : 'codex-server-model-log',
        effort: efforts.size === 1 ? [...efforts][0] : undefined };
    },
  };
}
