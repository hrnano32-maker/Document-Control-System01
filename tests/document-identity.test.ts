import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import vm from 'node:vm';

async function setup() {
  const output = await build({
    entryPoints: ['src/services/documentIdentity.ts'], bundle: true, platform: 'node', format: 'cjs', write: false,
    plugins: [{ name: 'mock-callable', setup(b) {
      b.onResolve({ filter: /firebase/ }, args => ({ path: args.path, namespace: 'fake' }));
      b.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents:
        'export const firebaseFunctions={}; export const httpsCallable=(_,name)=>async data=>calls.push({name,data});' }));
    } }],
  });
  const calls: any[] = [];
  const context = { module: { exports: {} as any }, calls, window: { confirm: () => false } };
  vm.runInNewContext(output.outputFiles[0].text, context);
  return { calls, api: context.module.exports, window: context.window };
}
const dcc = { userRole: 'DCC_ADMIN' };
const dar = { id: 'DAR-TEST', docNo: 'WI-01', docNameTh: 'ชื่อเอกสาร', status: 'REGISTERED', requestType: 'NEW',
  additionalDocuments: [{ docNo: 'WI-02', docNameTh: 'ใบงาน', reason: 'ใหม่', revision: '00' }] };

test('DAR form sends only changed rows with original identity, preserving other fields', async () => {
  const { api, calls } = await setup();
  const values = structuredClone(dar);
  values.additionalDocuments[0].docNo = ' wi-03 ';
  assert.equal(await api.saveDarIdentityIfChanged(dcc, dar, values, 'แก้รหัส'), true);
  assert.equal(calls[0].name, 'correctDocumentIdentity');
  const data = calls[0].data;
  assert.equal(data.kind, 'DAR');
  assert.equal(data.edits.length, 1);
  assert.equal(data.edits[0].index, 1);
  assert.equal(data.edits[0].before.docNo, 'WI-02');
  assert.equal(data.edits[0].after.docNo, 'WI-03');
  assert.equal(data.edits[0].after.reason, undefined);
  await assert.rejects(api.saveDarIdentityIfChanged(dcc, dar, { ...values, targetEffectiveDate: '2026-12-22' }, 'แก้รหัส'), /แยก/);
  assert.equal(await api.saveDarIdentityIfChanged(dcc, dar, { ...dar, targetEffectiveDate: '2026-12-22' }, 'แก้วัน'), false);
  assert.equal(calls.length, 1);
});

test('new title and number on Master require a DCC role and reason, pending revisions require explicit confirmation', async () => {
  const { api, calls, window } = await setup();
  const master = { id: 'WI-01', docNo: 'WI-01', docNameTh: 'ใบงาน', currentRevision: '00', status: 'ACTIVE' };
  const values = { ...master, docNameEn: 'Work sheet' };
  await assert.rejects(api.correctMasterIdentity({ userRole: 'STAFF' }, master, values, 'ชื่อ'), /เฉพาะ DCC/);
  await assert.rejects(api.correctMasterIdentity(dcc, master, values, ' '), /เหตุผล/);
  await api.correctMasterIdentity(dcc, master, values, 'แก้ชื่อ');
  assert.equal(calls[0].data.kind, 'MASTER');
  assert.equal(calls[0].data.edits[0].after.docNameEn, 'Work sheet');
  const rev = { ...dar, requestType: 'REVISION', status: 'APPROVED' };
  const form = { ...rev, docNo: 'WI-04' };
  await assert.rejects(api.saveDarIdentityIfChanged(dcc, rev, form, 'แก้รหัส'), /ยกเลิก/);
  assert.equal(calls.length, 1);
  window.confirm = () => true;
  assert.equal(await api.saveDarIdentityIfChanged(dcc, rev, form, 'แก้รหัส'), true);
  assert.equal(calls.length, 2);
});
