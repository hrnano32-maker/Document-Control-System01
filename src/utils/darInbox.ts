import type { DarRecord } from '../types';

export const needsDccReview = (dar: DarRecord) =>
  dar.status === 'PENDING_REVIEW' || dar.status === 'UNDER_REVIEW';

// Keep the query's newest-first order within each group. A DAR with several
// document numbers still needs just one decision.
export function darReviewQueue(dars: DarRecord[]) {
  return [
    ...dars.filter(row => row.status === 'PENDING_REVIEW'),
    ...dars.filter(row => row.status === 'UNDER_REVIEW'),
  ];
}

// Replayed snapshots and changes to a title or signature are not new submissions.
export function newSubmissions(queue: DarRecord[], previous: ReadonlySet<string> | null) {
  return previous ? queue.filter(dar => dar.status === 'PENDING_REVIEW' && !previous.has(dar.id)) : [];
}

export const darRequestLabel = (dar: DarRecord) =>
  dar.requestType === 'NEW' ? 'ขอขึ้นทะเบียน' : dar.requestType === 'REVISION' ? 'ขอแก้ไข' : 'ขอยกเลิก';
