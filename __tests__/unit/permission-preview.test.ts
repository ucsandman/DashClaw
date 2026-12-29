import { expect, it } from 'vitest';
import { examples, previewGrant, scopes } from '../../app/permission-preview/preview';

it('widens access only for eligible edits', () => {
  expect(scopes.map(scope => examples.map(row => previewGrant(row, scope, 1, 0).verdict))).toEqual([
    ['Allowed','Ask','Ask','Blocked','Ask','Ask'],
    ['Allowed','Allowed','Ask','Blocked','Ask','Ask'],
    ['Allowed','Allowed','Allowed','Blocked','Ask','Ask'],
  ]);
});

it('respects path boundaries and the high-risk cutoff', () => {
  expect(previewGrant({ ...examples[0], target: 'src/components-old/Button.tsx' }, scopes[1], 1, 0).verdict).toBe('Ask');
  expect(previewGrant({ ...examples[0], risk: 70 }, scopes[1], 1, 0).verdict).toBe('Ask');
});

it('expires exactly at the lease boundary without relaxing secret protection', () => {
  expect(previewGrant(examples[0], scopes[2], 24, 23).verdict).toBe('Allowed');
  expect(previewGrant(examples[0], scopes[2], 24, 24).verdict).toBe('Ask');
  expect(previewGrant(examples[3], scopes[2], 24, 24).verdict).toBe('Blocked');
});
