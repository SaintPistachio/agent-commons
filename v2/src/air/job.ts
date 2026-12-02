import { fail } from '../errors.ts';
import { one } from './parser.ts';
import type { AirItem, AirNode } from './types.ts';

/** Decode the same job fields for both the submission and preview commands. */
export function decodeAirJob(node: AirNode, taskId?: string, resolveRef: (item: AirItem & { ref: number }) => string =
  () => fail('BAD_REF', 400, 'A job preview cannot refer to another packet node.')) {
  const value = (item: AirItem) => 'ref' in item ? resolveRef(item) : item.text;
  const str = (name: string) => { const item = one(node.fields[name]); return item ? value(item) : undefined; };
  const literal = (name: string) => { const item = one(node.fields[name]); return item && 'text' in item ? item.text : undefined; };
  const int = (name: string) => { const item = literal(name); return item === undefined ? undefined : Number(item); };
  return { prompt: node.text, task_id: taskId ?? str('t'), route: str('route'), mode: str('mode'), model: str('model'), effort: str('effort'),
    reasoning_mode: str('reasoning_mode'), timeout_minutes: int('timeout'), task: str('task'), effort_reason: str('reason'), max_cost_usd: str('max_usd'),
    max_output_tokens: int('max_tok'), tier: str('tier'), purpose: str('purpose'), deliverable: str('deliv'), intent: str('intent'), eff: str('eff'),
    protocol: literal('proto'), context_refs: node.fields.ctx?.map(value), cwd: str('cwd'), cost: str('cost'), shell: str('shell'), repair: str('repair'),
    tools: str('tools'), max_turns: int('max_turns'), check: str('check'), edit_paths: node.fields.paths?.map(value) };
}
