import { Option } from 'effect';
import { expect, test } from 'vitest';
import { refusalReason } from '../../src/models/model-errors.ts';
import { safeErrorMessage } from '../../src/platform/errors.ts';

test('a refusal gives its error message, else a subscription detail, redacted', () => {
  expect(refusalReason(JSON.stringify({ detail: 'Unsupported parameter: example' }))).toEqual(
    Option.some('Unsupported parameter: example'),
  );
  expect(
    refusalReason(JSON.stringify({ error: { message: 'Rejected Bearer secret-token' } })),
  ).toEqual(Option.some('Rejected Bearer [redacted]'));
  // An error that is not an object leaves the detail to say why.
  expect(refusalReason(JSON.stringify({ error: 'Private', detail: 'Plan limit' }))).toEqual(
    Option.some('Plan limit'),
  );
});

test('a body that gives no reason in text has none', () => {
  // A message that is not text, even beside a detail, is left to the SDK.
  expect(refusalReason(JSON.stringify({ error: { message: 5 }, detail: 'Ignored' }))).toEqual(
    Option.none(),
  );
  expect(refusalReason(JSON.stringify(['Unexpected']))).toEqual(Option.none());
  expect(refusalReason('Gateway unavailable')).toEqual(Option.none());
});

test('displayed errors are bounded and remove bearer credentials', () => {
  expect(safeErrorMessage('Rejected Bearer private-access-token')).toBe(
    'Rejected Bearer [redacted]',
  );
  expect(safeErrorMessage('  First\nsecond  ')).toBe(' First second ');
  expect(safeErrorMessage('x'.repeat(2000))).toHaveLength(500);
});
