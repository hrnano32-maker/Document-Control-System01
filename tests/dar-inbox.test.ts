import test from 'node:test';
import assert from 'node:assert/strict';
import type { DarRecord } from '../src/types';
import { darReviewQueue, newSubmissions } from '../src/utils/darInbox';

const dar = (id: string, status: DarRecord['status']): DarRecord =>
  ({ id, status, requestType: 'NEW', requestDept: 'HR', additionalDocuments: [{ docNo: 'WI-02' }] } as DarRecord);

test('DCC inbox keeps one entry per DAR and excludes processed or withdrawn requests', () => {
  const rows = [dar('1','REGISTERED'),dar('2','APPROVED'),dar('3','REJECTED'),dar('4','CANCELLED'),
    dar('5','UNDER_REVIEW'),dar('6','PENDING_REVIEW'),dar('7','PENDING_REVIEW')];
  const queue = darReviewQueue(rows);
  assert.deepEqual(queue.map(row => row.id), ['6','7','5']);
  assert.deepEqual(newSubmissions(queue, null), []);
  assert.deepEqual(newSubmissions(queue, new Set()), queue.slice(0, 2));
});

test('a replacement request alerts even at the same count, but replay, corrections and progress do not', () => {
  const initial = [dar('1','PENDING_REVIEW'), dar('2','PENDING_REVIEW'), dar('3','PENDING_REVIEW')];
  const known = new Set(initial.map(row => row.id));
  assert.deepEqual(newSubmissions([...initial], known), []);
  const update = darReviewQueue([dar('1','REGISTERED'), dar('2','UNDER_REVIEW'),
    {...initial[2],docNameTh:'แก้ไขรายละเอียด'}, dar('4','PENDING_REVIEW')]);
  assert.equal(update.length,initial.length);
  assert.deepEqual(newSubmissions(update,known).map(row => row.id),['4']);
});
