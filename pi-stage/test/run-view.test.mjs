import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRun, formatDuration, sessionStamp } from '../frontend/src/app/run-model.ts';

test('run view derives turns, calls and duration without inventing model timing', () => {
  const run = buildRun([
    { id: 'u', type: 'user', title: 'You', detail: 'hello', ts: 1_000 },
    { id: 'a', type: 'assistant', title: 'Assistant', detail: 'world', thinking: 'think', ts: 1_400 },
    { id: 'c', type: 'tool_call', title: 'read', detail: '{"path":"a.ts"}', ts: 1_900 },
    { id: 'r', type: 'tool_result', title: 'read', detail: 'ok', ts: 2_200 },
  ], { cwd: 'C:/work/app', tools: ['read'], systemTokens: 12 });
  assert.equal(run.turns, 1);
  assert.equal(run.calls, 1);
  assert.equal(run.durationMs, 1_200);
  assert.equal(formatDuration(1_200), '1s');
  assert.equal(formatDuration(null), '—');
  assert.equal(run.messages[0].role, 'SYSTEM');
  assert.equal(run.messages.find((item) => item.id === 'a')?.turn, 1);
  assert.equal(run.segments[0].weight, 400);
  assert.equal(JSON.stringify(run).includes('ttft'), false);
  assert.equal(sessionStamp('C:/sessions/2026-10-04T09-52-23-761Z_abc.jsonl'), Date.parse('2026-10-04T09:52:23.761Z'));
  assert.equal(buildRun([{ id: 'only', type: 'user', ts: 5 }]).durationMs, null);
});
