import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DarRecord, DistributionRecord } from '../src/types';
import { darOriginalState, writeAndVerify } from '../src/utils/darOriginal';

const dar = {
  id: 'DAR-01', docNo: 'WI-HR-01', docNameTh: 'เอกสาร', docNameEn: '', requestDept: 'HR',
  reasonForChange: 'ขึ้นทะเบียน', requestDate: '2026-01-01', currentRevision: 'N/A', proposedRevision: '00',
  requestType: 'NEW', status: 'REGISTERED', attachments: [0, 1].map(i => ({
    name: 'same.pdf', type: 'application/pdf', storagePath: `dcs/dar-attachments/hr/DAR-01/${i}.pdf`, size: '1 KB',
  })),
} as DarRecord;
const distributions = [{ darReferenceId: dar.id, stampStatus: 'COMPLETED' }] as DistributionRecord[];
const downloadedAt = '2026-12-01T00:00:00Z';
const partial = { ...dar, originalDownloads: { 0: { downloadedAt } } };
const done = { ...dar, originalDownloads: { 0: { downloadedAt, deletedAt: downloadedAt }, 1: { downloadedAt, deletedAt: downloadedAt } } };

test('per-file state preserves access to remaining files and distinguishes pending cleanup', () => {
  assert.equal(darOriginalState(dar, [], true).disabled, true);
  assert.equal(darOriginalState(dar, [], false).disabled, false);
  assert.equal(darOriginalState({ ...dar, status: 'APPROVED' }, distributions, true).disabled, true);
  assert.equal(darOriginalState(partial, distributions, true).disabled, false);
  assert.match(darOriginalState(partial, distributions, true).label, /1\/2/);
  assert.match(darOriginalState(partial, distributions, true, 0).label, /รอลบ/);
  assert.equal(darOriginalState(partial, distributions, true, 0).disabled, true);
  assert.equal(darOriginalState(partial, distributions, true, 1).disabled, false);
  assert.equal(darOriginalState(done, distributions, true).disabled, true);
  assert.equal(darOriginalState(done, distributions, false).disabled, true);
  assert.match(darOriginalState(done, distributions, true).label, /ลบออนไลน์แล้ว/);
});

const pdf = new Blob(['%PDF-1.7 example']);
const expected = createHash('sha256').update('%PDF-1.7 example').digest('hex');
function fileHandle(mode = 'ok', existing = new Blob([])) {
  let disk = existing, staged = existing;
  const calls: string[] = [];
  const handle = {
    getFile: async () => { calls.push('read'); return disk; },
    createWritable: async () => ({
      write: async (blob: Blob) => { calls.push('write'); staged = blob; },
      close: async () => {
        calls.push('close');
        if (mode === 'full') throw Error('disk full');
        disk = mode === 'corrupt' ? new Blob(['%PDF-1.7 examplX']) : staged;
      },
      abort: async () => { calls.push('abort'); },
    }),
  } as unknown as FileSystemFileHandle;
  return { handle, calls };
}

test('local confirmation requires close followed by a byte-for-byte readback', async () => {
  const file = fileHandle();
  assert.equal(await writeAndVerify(file.handle, pdf), expected);
  assert.deepEqual(file.calls, ['read', 'write', 'close', 'read']);
  const full = fileHandle('full');
  await assert.rejects(writeAndVerify(full.handle, pdf), /disk full/);
  assert.equal(full.calls.at(-1), 'abort');
  await assert.rejects(writeAndVerify(fileHandle('corrupt').handle, pdf), /ไม่ผ่าน/);
  await assert.rejects(writeAndVerify(fileHandle().handle, new Blob([])), /ไม่สมบูรณ์/);
});

test('same name does not replace another original and an identical file can be verified again', async () => {
  const file = fileHandle('ok', new Blob(['%PDF-other']));
  await assert.rejects(writeAndVerify(file.handle, pdf), /เลือกชื่อใหม่/);
  assert.deepEqual(file.calls, ['read']);
  const same = fileHandle('ok', pdf);
  assert.equal(await writeAndVerify(same.handle, pdf), expected);
  assert.deepEqual(same.calls, ['read']);
});

test('DCC flow cancels a failed write and resumes an offline confirmation without a second download', async () => {
  const bundle = await build({
    entryPoints: ['src/services/dcsRepository.ts'], write: false, platform: 'node', format: 'cjs', bundle: true, packages: 'external',
    plugins: [{ name: 'mock-dcs', setup(b) {
      b.onResolve({ filter: /^(firebase\/.*|\.\.\/lib\/firebase)$/ }, args => ({ path: args.path, namespace: 'mock' }));
      b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: `
        module.exports = {
          auth: {currentUser: {uid:'dcc', getIdToken: async () => 'test'}},
          httpsCallable: (_,name) => async data => globalThis.finish(name, data)
        }
      ` }));
    } }],
  });
  let handle = fileHandle('full').handle, offline = false, downloads = 0, confirm = false;
  const storage = new Map<string, string>(), receipts: any[] = [];
  const context = {
    module: { exports: {} as typeof import('../src/services/dcsRepository') }, require: createRequire(import.meta.url),
    URLSearchParams, crypto, Uint8Array, console,
    window: { confirm: () => confirm, showSaveFilePicker: async () => handle },
    localStorage: {
      getItem: (k: string) => storage.get(k), setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    fetch: async (_url: string, options: any) => {
      downloads++;
      return { ok: true, headers: { get: (k: string) => options.headers[k] }, blob: async () => pdf };
    },
    finish: (name: string, receipt: any) => {
      assert.equal(name, 'finishDarOriginal');
      receipts.push(receipt);
      if (offline) throw new Error('offline');
      return { data: { status: receipt.cancel ? 'CANCELLED' : 'DELETED' } };
    },
  };
  vm.runInNewContext(bundle.outputFiles[0].text, context);
  const save = () => context.module.exports.saveDarOriginal(dar.id, 0, 'same.pdf');
  await save();
  assert.equal(downloads, 0);
  confirm = true;
  await assert.rejects(save(), /disk full/);
  assert.equal(receipts.length, 1); assert.equal(receipts[0].cancel, true);
  assert.equal(storage.size, 0);
  handle = fileHandle().handle; offline = true;
  await assert.rejects(save(), /บันทึกลงเครื่องแล้ว/);
  assert.equal(receipts[1].digest, expected);
  assert.equal(storage.size, 1);
  offline = false;
  assert.equal(await save(), 'DELETED');
  assert.equal(downloads, 2);
  assert.equal(receipts[1].transferId, receipts[2].transferId);
  assert.equal(storage.size, 0);
});

test('rendered list and all viewer download buttons reflect the live DAR without affecting previous PDFs', async () => {
  const state = {
    dars: [done] as DarRecord[], distributions, documents: [], masterListDocuments: [], darSync: 'ready',
    currentUser: { userRole: 'DCC_ADMIN', currentDept: 'DCC', position: 'DCC' },
    selectedDocumentForView: { darId: dar.id, darAttachmentIndex: 0, darAttachmentGroup: 'new', fileName: 'same.pdf' },
  };
  const bundle = await build({
    stdin: { contents: "export {DarManagement} from './src/components/DarManagement'; export {DocumentViewerModal} from './src/components/DocumentViewerModal';", resolveDir: process.cwd() },
    write: false, platform: 'node', format: 'cjs', bundle: true, packages: 'external',
    plugins: [{ name: 'mock-repository', setup(b) {
      b.onResolve({ filter: /\/(DcsContext|dcsRepository|masterDateRepository)$/ }, args => ({ path: args.path, namespace: 'mock' }));
      b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: 'module.exports = {useDcs: () => globalThis.state}' }));
    } }],
  });
  const context = { module: { exports: {} as Record<string, React.FC> }, state, require: createRequire(import.meta.url), console };
  vm.runInNewContext(bundle.outputFiles[0].text, context);
  const { DarManagement, DocumentViewerModal } = context.module.exports;
  const list = () => renderToStaticMarkup(<DarManagement />);
  const view = () => renderToStaticMarkup(<DocumentViewerModal />);
  assert.match(list(), /aria-label="ดาวน์โหลด DAR-01" disabled=""/);
  assert.match(view(), /ดาวน์โหลดแล้ว · ลบออนไลน์แล้ว/);
  assert.equal((view().match(/<button[^>]*disabled=""[^>]*class="disabled:opacity-50/g) || []).length, 3);
  state.dars = [partial];
  assert.doesNotMatch(list(), /aria-label="ดาวน์โหลด DAR-01" disabled/);
  assert.match(view(), /รอลบออนไลน์/);
  state.selectedDocumentForView.darAttachmentGroup = 'previous';
  assert.doesNotMatch(view(), /รอลบออนไลน์|<button[^>]*disabled=""[^>]*class="disabled:opacity-50/);
});
