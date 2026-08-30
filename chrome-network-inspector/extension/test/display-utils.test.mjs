import assert from 'node:assert/strict';
import { test } from 'node:test';

import { oneLine } from '../../display-utils.mjs';

test('browser display strings cannot inject terminal control sequences', () => {
  const title = 'Safe\u001b[31m red\u0007\nnext';
  const sanitized = oneLine(title, 100);
  assert.doesNotMatch(sanitized, /[\u0000-\u001f\u007f-\u009f]/);
  assert.equal(sanitized, 'Safe[31m rednext');
});
