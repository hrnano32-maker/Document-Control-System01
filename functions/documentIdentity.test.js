const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDocumentIdentityCorrection, masterIdForCode } = require('./documentIdentity');

class HttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const primary = { docNo: 'WI-01', docNameTh: 'ชื่อเดิม', docNameEn: '' };
const extra = { docNo: 'WI-02', docNameTh: 'รายการเพิ่ม', docNameEn: 'Form' };
const corrected = { docNo: 'WI-10', docNameTh: 'วิธีตรวจสอบ', docNameEn: 'Inspection' };
const changes = [{ index: 0, before: primary, after: corrected }];
const darRequest = { kind: 'DAR', id: 'DAR-1', status: 'REGISTERED', requestType: 'NEW', reason: 'แก้คำผิด', edits: changes };
const masterRequest = { kind: 'MASTER', id: 'WI-01', status: 'ACTIVE', currentRevision: '00', darReferenceId: 'DAR-1', reason: 'แก้คำผิด', edits: changes };
function setup() {
  const data = new Map([
    ['users/dcc', { active: true, role: 'DCC_ADMIN' }],
    ['dcs_dars/DAR-1', { ...primary, status: 'REGISTERED', proposedRevision: '00', requestType: 'NEW',
      additionalDocuments: [{ ...extra, revision: '00', reason: 'ใหม่' }], attachments: [{ storagePath: 'source' }] }],
    ...[primary, extra].map(row => ['dcs_documents/' + row.docNo, { ...row, id: row.docNo, darReferenceId: 'DAR-1',
      ownerDept: 'HR', currentRevision: '00', status: 'ACTIVE', currentFileStoragePath: 'archive', revisionHistory: [{ rev: '00' }] }]),
    ['dcs_distributions/current', { ...primary, docId: 'WI-01', revision: '00', darReferenceId: 'DAR-1', receipts: { HR: 'signed' } }],
    ['dcs_distributions/older', { ...primary, docId: 'WI-01', revision: '01' }],
    ['dcs_copy_requests/open', { ...primary, status: 'PENDING', distributionId: 'current' }],
    ['dcs_document_returns/closed', { ...primary, status: 'CONFIRMED', distributionId: 'current' }],
  ]);
  let count = 0;
  const ref = path => ({ path, id: path.split('/')[1], get: async () => ({
    id: path.split('/')[1], ref: ref(path), exists: data.has(path), data: () => structuredClone(data.get(path)),
  }) });
  const db = {
    collection: name => ({
      doc: (id = 'auto-' + ++count) => ref(name + '/' + id),
      where: (field, op, value) => ({ get: async () => {
        assert.equal(op, '==');
        const paths = [...data].filter(([k, v]) => k.startsWith(name + '/') && v[field] === value);
        return { docs: await Promise.all(paths.map(([k]) => ref(k).get())) };
      } }),
    }),
    async runTransaction(fn) {
      const copy = structuredClone(data);
      let writing = false;
      const result = await fn({
        get: r => { assert.equal(writing, false); return r.get(); },
        update: (r, patch) => { writing = true; assert.ok(copy.has(r.path)); Object.assign(copy.get(r.path), patch); },
        set: (r, value) => { writing = true; copy.set(r.path, value); },
      });
      for (const [k, v] of copy) data.set(k, v);
      return result;
    },
  };
  const call = createDocumentIdentityCorrection({ getFirestore: () => db, HttpsError });
  return { data, db, call: (body = darRequest, uid = 'dcc') => call({ auth: { uid }, data: body }) };
}

test('DCC can fix primary and extra registered rows atomically without touching files or signed history', async () => {
  const { data, db, call } = setup();
  const edits = [...changes, { index: 1, before: extra, after: { ...extra, docNo: 'wi-22', docNameTh: 'แบบฟอร์ม' } }];
  assert.deepEqual(await call({ ...darRequest, edits }), { corrected: 2 });
  assert.equal(await masterIdForCode(db, 'wi-10'), primary.docNo);
  assert.equal(await masterIdForCode(db, 'WI-22'), extra.docNo);
  assert.equal(data.has('dcs_documents/WI-10'), false);
  const master = data.get('dcs_documents/WI-01'), dar = data.get('dcs_dars/DAR-1');
  assert.equal(master.docNo, corrected.docNo);
  assert.equal(master.currentFileStoragePath, 'archive');
  assert.deepEqual(master.revisionHistory, [{ rev: '00' }]);
  assert.equal(dar.docNameEn, 'Inspection');
  assert.equal(dar.attachments[0].storagePath, 'source');
  assert.equal(dar.additionalDocuments[0].docNo, 'WI-22');
  assert.equal(dar.additionalDocuments[0].reason, 'ใหม่');
  assert.equal(data.get('dcs_documents/WI-02').docNameTh, 'แบบฟอร์ม');
  assert.equal(data.get('dcs_distributions/current').docNameTh, corrected.docNameTh);
  assert.equal(data.get('dcs_distributions/current').receipts.HR, 'signed');
  assert.equal(data.get('dcs_distributions/older').docNo, primary.docNo);
  assert.equal(data.get('dcs_copy_requests/open').docNo, corrected.docNo);
  assert.equal(data.get('dcs_document_returns/closed').docNo, primary.docNo);
  const log = data.get('dcs_audit_logs/auto-1');
  assert.equal(log.actorUid, 'dcc');
  assert.equal(log.details.reason, darRequest.reason);
  assert.deepEqual(log.details.changes[0], { ...changes[0], masterId: primary.docNo });
});

test('Master edits find the right additional row, can be repeated, and reject a stale form', async () => {
  const { data, call, db } = setup();
  const request = { ...masterRequest, id: extra.docNo, edits: [{ index: 0, before: extra, after: corrected }] };
  await call(request);
  await assert.rejects(call(request), /เปลี่ยนแล้ว/);
  await call({ ...request, edits: [{ index: 0, before: corrected, after: { ...corrected, docNo: 'WI-30' } }] });
  assert.equal(await masterIdForCode(db, 'WI-30'), extra.docNo);
  assert.equal(data.get('dcs_dars/DAR-1').docNo, primary.docNo);
  assert.equal(data.get('dcs_dars/DAR-1').additionalDocuments[0].docNo, 'WI-30');
});

test('DCC can correct a NEW DAR before registration without creating a Master', async () => {
  for (const status of ['PENDING_REVIEW', 'APPROVED']) {
    const { data, call } = setup();
    data.get('dcs_dars/DAR-1').status = status;
    data.delete('dcs_documents/WI-01');
    await call({ ...darRequest, status });
    assert.equal(data.get('dcs_dars/DAR-1').docNo, corrected.docNo);
    assert.equal(data.has('dcs_documents/WI-10'), false);
    assert.equal(data.has('dcs_document_codes/WI-10'), false);
  }
});

test('pending revision keeps the previous PDF snapshot and proposed title separate from the prior Master', async () => {
  for (const alreadyCorrected of [false, true]) {
    const { data, call } = setup();
    const previousRevision = { docNo: primary.docNo, sourceDocumentId: primary.docNo, attachments: ['old.pdf'] };
    data.set('dcs_dars/DAR-2', { ...primary, status: 'APPROVED', requestDept: 'HR', currentRevision: '00',
      proposedRevision: '01', requestType: 'REVISION', previousRevision });
    if (alreadyCorrected) await call(masterRequest);
    await call({ ...darRequest, id: 'DAR-2', requestType: 'REVISION', status: 'APPROVED' });
    assert.deepEqual(data.get('dcs_dars/DAR-2').previousRevision, previousRevision);
    assert.equal(data.get('dcs_dars/DAR-2').docNameTh, corrected.docNameTh);
    assert.equal(data.get('dcs_dars/DAR-1').docNo, corrected.docNo);
    assert.equal(data.get('dcs_documents/WI-01').docNameTh, alreadyCorrected ? corrected.docNameTh : primary.docNameTh);
  }
});

test('invalid, stale, duplicate and unauthorized changes leave all collections unchanged', async () => {
  const { data, call } = setup();
  data.set('users/staff', { role: 'STAFF', active: true });
  data.set('users/inactive', { role: 'DCC_ADMIN', active: false });
  data.set('dcs_document_codes/RESERVED', { masterId: 'WI-02' });
  const snapshot = structuredClone(data);
  for (const uid of ['', 'staff', 'inactive']) await assert.rejects(call(masterRequest, uid), /เข้าสู่ระบบ|เฉพาะ DCC/);
  for (const fields of [{ docNo: 'wi-02' }, { docNo: 'RESERVED' }, { docNo: ' ' }, { docNameTh: '' }]) {
    await assert.rejects(call({ ...darRequest, edits: [{ index: 0, before: primary, after: { ...primary, ...fields } }] }));
  }
  await assert.rejects(call({ ...darRequest, edits: [...changes, { index: 1, before: extra, after: corrected }] }), /ซ้ำ/);
  await assert.rejects(call({ ...darRequest, reason: '  ' }));
  await assert.rejects(call({ ...masterRequest, currentRevision: '01' }), /เปลี่ยนแล้ว/);
  await assert.rejects(call({ ...darRequest, status: 'APPROVED' }), /เปลี่ยนแล้ว/);
  assert.deepEqual(data, snapshot);
});
