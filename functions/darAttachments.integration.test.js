const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
const { Readable, Writable } = require('node:stream');
const { randomUUID, createHash } = require('node:crypto');
const { createDarOriginalTransfer } = require('./darOriginalTransfer');
const { PDFDocument, PDFName, PDFString } = require('pdf-lib');
const helpers = require('./darAttachments');
const { controlledStamp, CONTROLLED_STAMP_VERSION } = require('./controlledStamp');
const source = fs.readFileSync(require.resolve('./index.js'), 'utf8');
async function setup(count = 2, legacy = false) {
  const darId = 'DAR-2026-0001', records = new Map(), files = new Map(), copied = [];
  const attachments = [];
  for (let i = 0; i < count; i++) {
    const pdf = await PDFDocument.create(); pdf.addPage([595 + i, 842]);
    const path = `dcs/dar-attachments/hr/${darId}/${i + 1}-same.pdf`;
    files.set(path, Buffer.from(await pdf.save())); attachments.push({ name: 'same.pdf', size: '1 KB', type: 'application/pdf', storagePath: path });
  }
  const dar = { id: darId, docNo: 'WI-HR-01', status: 'REGISTERED', requestType: 'NEW', requestDept: 'HR', attachments, distributionHolders: [{ checked: true, dept: 'HR', copies: '1' }, { checked: true, dept: 'QA/QC', copies: '1' }], attachmentFileName: attachments[0].name, attachmentFileSize: '1 KB', attachmentFileType: 'application/pdf', attachmentStoragePath: attachments[0].storagePath };
  if (legacy) delete dar.attachments;
  records.set('dcs_dars/' + darId, dar);
  records.set('dcs_documents/WI-HR-01', { darReferenceId: darId, status: 'ACTIVE', currentRevision: '00', docNo: 'WI-HR-01', docNameTh: 'เอกสารทดสอบ', docType: 'WI', effectiveDate: '2026-10-23' });
  for (const [uid, department] of [['dcc', 'DCC'], ['hr', 'HR'], ['qa', 'QA/QC']]) records.set('users/' + uid, { active: true, department, role: uid === 'dcc' ? 'DCC_ADMIN' : 'STAFF' });
  const refs = name => ({ id: name.split('/').at(-1), name,
    get: async () => ({ exists: records.has(name), data: () => structuredClone(records.get(name)), ref: refs(name) }),
    update: async patch => Object.assign(records.get(name), patch),
    create: async data => { if (records.has(name)) throw Error('already-exists'); records.set(name, data); }, delete: async () => records.delete(name),
  });
  const db = { collection: name => ({
    doc: (id = randomUUID()) => refs(`${name}/${id}`),
    where: (field, _op, value) => ({
      limit() { return this; },
      get: async () => {
        const matches = [...records].filter(([key, data]) => key.startsWith(name + '/') && data[field] === value);
        return { empty: !matches.length, docs: matches.map(([key, data]) => ({ id: key.split('/').at(-1), data: () => structuredClone(data) })) };
      },
    }),
  }), runTransaction: async cb => cb({
    get: ref => ref.get(), set: (ref, data) => records.set(ref.name, data), delete: ref => records.delete(ref.name),
    update: (ref, data) => {
      for (const [field, value] of Object.entries(data)) {
        const parts = field.split('.'), key = parts.pop();
        const target = parts.reduce((obj, part) => obj[part] ??= {}, records.get(ref.name));
        target[key] = value;
      }
    },
  }) };
  const storage = { generation: '101', fail: false, deletes: [] };
  const bucket = { file: (path, options) => ({ path, exists: async () => [files.has(path)],
    getMetadata: async () => [{ generation: storage.generation, size: files.get(path)?.length, contentType: 'application/pdf' }],
    download: async () => { assert.equal(options.generation, storage.generation); return [files.get(path)]; },
    copy: async target => { copied.push(target.path); if (!files.has(path)) throw Error('missing source'); files.set(target.path, files.get(path)); },
    save: async bytes => files.set(path, Buffer.from(bytes)), delete: async () => {
      storage.deletes.push(path);
      if (storage.fail) throw Object.assign(Error('retry later'), { code: 503 });
      if (options && options.preconditionOpts.ifGenerationMatch !== storage.generation) throw Object.assign(Error('changed'), { code: 412 });
      if (!files.delete(path) && options) throw Object.assign(Error('missing'), { code: 404 });
    },
    createReadStream: () => Readable.from(files.get(path)),
  }) };
  const context = { ...helpers, exports: {}, REGION: 'test', Buffer, Date, PDFDocument, controlledStamp, CONTROLLED_STAMP_VERSION,
    masterIdForCode: require('./documentIdentity').masterIdForCode,
    onCall: (_, cb) => cb, onRequest: (_, cb) => cb, getAuth: () => ({ verifyIdToken: async token => ({ uid: token }) }),
    requireDcc: async req => { if (req.auth?.uid !== 'dcc') throw Error('DCC required'); },
    cleanText: value => String(value || ''), safeSegment: value => String(value).replace(/[^A-Za-z0-9_.-]/g, '_'),
    getFirestore: () => db, getStorage: () => ({ bucket: () => bucket }), setDownloadCors(response) { response.set('Access-Control-Allow-Origin', '*'); },
    loadPdf: async path => PDFDocument.load(files.get(path)), savePdf: async (pdf, path) => bucket.file(path).save(await pdf.save()), notifyDistributionReady: async () => {},
    HttpsError: class extends Error { constructor(code, message) { super(message); this.code = code; } }, console,
  };
  context.revisionWorkflow = { ensureReturnsForDistribution: async () => {}, cancelReturns: async () => {} };
  context.isPreviousPath = require('./darRevisionWorkflow').isPreviousPath;
  const transfer = context.darOriginalTransfer = createDarOriginalTransfer(context);
  vm.createContext(context);
  for (const [startText, endText] of [['exports.createAutomaticDistributionFromDar =', '\n// Re-issuing'], ['exports.stampControlledCopies =', '\nexports.createAutomaticDistributionFromDar'], ['exports.deleteDarDraft =', '\nasync function requireDcc'], ['exports.downloadDarAttachmentFile =', null]]) {
    const start = source.indexOf(startText), end = endText ? source.indexOf(endText, start) : source.length;
    vm.runInContext(source.slice(start, end), context);
  }
  const invoke = () => context.exports.createAutomaticDistributionFromDar({ auth: { uid: 'dcc' }, data: { darId } });
  const download = async (uid, index, group = 'new', mode = 'preview', transferId = randomUUID()) => {
    let bytes = Buffer.alloc(0), code = 200, payload; const headers = {};
    const response = new Writable({ write(chunk, _, done) { bytes = Buffer.concat([bytes, chunk]); done(); } });
    response.set = (key, value) => { headers[key] = value; return response; }; response.status = value => { code = value; return response; }; response.json = value => { payload = value; return response; };
    response.send = buffer => { bytes = buffer; };
    await context.exports.downloadDarAttachmentFile({ method: 'GET', query: { darId, index: String(index), group, mode }, get: key => key === 'X-DCS-Transfer' ? transferId : 'Bearer ' + uid }, response);
    return { bytes, code, payload, headers, transferId };
  };
  const save = (index = 0) => download('dcc', index, 'new', 'save');
  const finish = (result, extra = {}, uid = 'dcc') => transfer.finish({ auth: { uid }, data: {
    darId, index: 0, transferId: result.transferId, digest: createHash('sha256').update(result.bytes).digest('hex'), ...extra,
  } });
  return { dar, attachments, records, files, copied, invoke, download, save, finish, transfer, storage, workflow: context.revisionWorkflow, handlers: context.exports };
}
test('automatic distribution after correcting a code uses the true Master ID and correct label', async () => {
  const h = await setup();
  h.records.set('dcs_document_codes/WI-HR-10', { masterId: 'WI-HR-01' });
  h.dar.docNo = 'WI-HR-10';
  h.records.get('dcs_documents/WI-HR-01').docNo = h.dar.docNo;
  const result = await h.invoke();
  const distribution = h.records.get('dcs_distributions/' + result.distributionId);
  assert.equal(distribution.docId, 'WI-HR-01');
  assert.equal(distribution.docNo, 'WI-HR-10');
  assert.equal(distribution.sourceStoragePaths.length, 2);
});
test('multiple PDF sources produce one distribution, all stamped department files and all clean originals', async () => {
  const h = await setup(); const result = await h.invoke();
  const data = h.records.get('dcs_distributions/' + result.distributionId);
  assert.equal(data.sourceStoragePaths.length, 2); assert.equal(new Set(data.sourceStoragePaths).size, 2); assert.equal(data.fileNames.length, 2);
  await h.handlers.stampControlledCopies({ auth: { uid: 'dcc' }, data: { distributionId: result.distributionId } });
  for (const dept of ['HR', 'QA/QC']) {
    assert.equal(data.departmentFileLists[dept].length, 2);
    for (let i = 0; i < 2; i++) {
      const pdf = await PDFDocument.load(h.files.get(data.departmentFileLists[dept][i]));
      assert.equal(pdf.getPage(0).getWidth(), 595 + i);
      assert.equal(pdf.getPage(0).node.lookup(PDFName.of('DCSControlledCopyDepartment'), PDFString).decodeText(), dept);
    }
  }
  assert.equal(h.records.get('dcs_documents/WI-HR-01').currentFileStoragePaths.length, 2);
  assert.equal((await h.invoke()).distributionId, result.distributionId);
  assert.equal([...h.records.keys()].filter(key => key.startsWith('dcs_distributions/')).length, 1);
});
test('legacy single PDF remains supported and 20 sources retain their order', async () => {
  for (const [count, legacy] of [[1, true], [20, false]]) {
    const h = await setup(count, legacy); const result = await h.invoke();
    assert.equal(h.records.get('dcs_distributions/' + result.distributionId).sourceStoragePaths.length, count);
  }
});
test('missing, corrupt, non-PDF or foreign-DAR sources fail before publishing any distribution', async () => {
  for (const kind of ['missing', 'corrupt', 'non-pdf', 'foreign']) {
    const h = await setup(); const last = h.dar.attachments[1];
    if (kind === 'missing') h.files.delete(last.storagePath);
    if (kind === 'corrupt') h.files.set(last.storagePath, Buffer.from('not a pdf'));
    if (kind === 'non-pdf') last.name = 'archive.zip';
    if (kind === 'foreign') last.storagePath = 'dcs/dar-attachments/hr/DAR-other/file.pdf';
    await assert.rejects(h.invoke());
    assert.equal([...h.records.keys()].filter(key => key.startsWith('dcs_distributions/')).length, 0); assert.equal(h.copied.length, 0);
  }
});
test('DCC and requesting department can preview the selected original bytes; other departments are denied', async () => {
  const h = await setup();
  for (const uid of ['dcc', 'hr']) for (let index = 0; index < 2; index++) {
    const result = await h.download(uid, index);
    assert.equal(result.code, 200); assert.deepEqual(result.bytes, h.files.get(h.attachments[index].storagePath));
    assert.match(result.headers['Content-Disposition'], /^attachment;/);
  }
  assert.equal((await h.download('qa', 1)).code, 403);
  assert.equal((await h.download('hr', 8)).code, 404);
  h.files.delete(h.attachments[1].storagePath); assert.equal((await h.download('hr', 1)).code, 404);
});
test('deleting an unapproved DAR deletes all its attachments and retains unrelated files', async () => {
  const h = await setup(); h.dar.status = 'PENDING_REVIEW'; h.files.set('unrelated.pdf', Buffer.from('keep'));
  await h.handlers.deleteDarDraft({ auth: { uid: 'hr' }, data: { darId: h.dar.id } });
  for (const file of h.attachments) assert.equal(h.files.has(file.storagePath), false);
  assert.equal(h.files.has('unrelated.pdf'), true); assert.equal(h.records.has('dcs_dars/' + h.dar.id), false);
});

test('previous PDFs download exact snapshot bytes for authorized DAR readers and are removed with an unapproved DAR', async () => {
  const h = await setup(), darId = h.dar.id;
  const path = `dcs/dar-previous/hr/${darId}/previous.pdf`;
  const bytes = Buffer.from(h.files.get(h.attachments[0].storagePath)); h.files.set(path, bytes);
  h.dar.previousRevision = { revision: '00', attachments: [{ name: 'previous.pdf', type: 'application/pdf', storagePath: path }] };
  assert.deepEqual((await h.download('hr', 0, 'previous')).bytes, bytes);
  assert.deepEqual((await h.download('dcc', 0, 'previous')).bytes, bytes);
  assert.equal((await h.download('qa', 0, 'previous')).code, 403);
  const goodPath = path; h.dar.previousRevision.attachments[0].storagePath = 'dcs/dar-previous/hr/OTHER/previous.pdf';
  assert.equal((await h.download('hr', 0, 'previous')).code, 404);
  h.dar.previousRevision.attachments[0].storagePath = goodPath; h.dar.status = 'PENDING_REVIEW';
  await h.handlers.deleteDarDraft({ auth: { uid: 'hr' }, data: { darId } });
  assert.ok(!h.files.has(path));
});

test('recall reconciliation failure cannot invalidate completed PDF distribution', async () => {
  const h=await setup();const result=await h.invoke();
  h.workflow.ensureReturnsForDistribution=async()=>{throw Error('temporary recall query failure')};
  await h.handlers.stampControlledCopies({auth:{uid:'dcc'},data:{distributionId:result.distributionId}});
  const data=h.records.get('dcs_distributions/'+result.distributionId);
  assert.equal(data.stampStatus,'COMPLETED');assert.equal(data.storageStatus,'AVAILABLE');assert.ok(h.files.has(data.departmentFileLists.HR[0]));
});

test('only a verified DCC receipt removes its exact attachment, preserving the other files and distribution', async () => {
  const h = await setup();
  h.dar.status = 'REJECTED';
  assert.equal((await h.save()).code, 409);
  h.dar.status = 'REGISTERED';
  assert.equal((await h.save()).code, 409);
  const { distributionId } = await h.invoke();
  assert.equal((await h.save()).code, 409);
  await h.handlers.stampControlledCopies({ auth: { uid: 'dcc' }, data: { distributionId } });
  const path = h.attachments[0].storagePath, keep = [...h.files.keys()].filter(key => key !== path);
  assert.equal((await h.download('hr', 0, 'new', 'save')).code, 403);
  assert.equal((await h.download('dcc', 0, 'new', 'download')).code, 409);
  const result = await h.save();
  assert.equal(result.code, 200);
  assert.equal(result.headers['X-DCS-Transfer'], result.transferId);
  assert.deepEqual(result.bytes, h.files.get(path));
  assert.equal((await h.save()).code, 409);
  await assert.rejects(h.finish(result, {}, 'hr'));
  await assert.rejects(h.finish(result, { index: 1 }));
  await assert.rejects(h.finish(result, { digest: 'mismatch' }));
  assert.ok(h.files.has(path)); assert.equal(h.dar.originalDownloads, undefined);
  assert.equal((await h.finish(result)).status, 'DELETED');
  assert.ok(h.dar.originalDownloads[0].deletedAt); assert.equal(h.dar.originalDownloads[1], undefined);
  assert.deepEqual([...h.files.keys()], keep);
  assert.equal((await h.finish(result)).status, 'DELETED');
  assert.equal((await h.save()).code, 410);
  assert.equal((await h.download('hr', 0)).code, 410);
  assert.equal((await h.download('dcc', 0)).code, 410);
  assert.equal((await h.save(1)).code, 200);
  const entries = [...h.records].filter(([key]) => key.startsWith('dcs_audit_logs/'));
  assert.equal(entries.length, 1);
  assert.equal(entries[0][1].actorUid, 'dcc');
  assert.equal(entries[0][1].details.fileName, 'same.pdf');
  assert.equal(entries[0][1].actionType, 'DAR_ORIGINAL_DOWNLOADED');
});

test('cancel, stale receipt and preview leave the server original intact', async () => {
  const h = await setup(1, true); h.dar.requestType = 'OBSOLETE';
  assert.equal((await h.download('dcc', 0)).code, 200);
  const result = await h.save();
  assert.equal((await h.finish(result, { cancel: true })).status, 'CANCELLED');
  assert.equal((await h.save()).code, 200);
  await assert.rejects(h.finish(result));
  await h.transfer.retry();
  assert.equal(h.storage.deletes.length, 0);
});

test('retry a failed purge without delivering a second time or deleting any replacement', async () => {
  for (const changed of [false, true]) {
    const h = await setup(); h.dar.requestType = 'OBSOLETE';
    const result = await h.save(); h.storage.fail = true;
    assert.equal((await h.finish(result)).status, 'PURGE_PENDING');
    assert.ok(h.dar.originalDownloads[0].downloadedAt);
    assert.equal((await h.save()).code, 410);
    h.storage.fail = false;
    if (changed) h.storage.generation = '102';
    await h.transfer.retry();
    assert.equal(h.files.has(h.attachments[0].storagePath), changed);
    assert.equal(!!h.dar.originalDownloads[0].deletedAt, !changed);
  }
});

test('previous uploads, unowned objects and cross-DAR paths cannot enter cleanup', async () => {
  const h = await setup(); h.dar.requestType = 'OBSOLETE'; h.dar.createdByUid = 'hr';
  for (const path of [`dcs/dar-attachments/hr/${h.dar.id}/previous-upload-01.pdf`,
    `dcs/dar-attachments/qa/${h.dar.id}/01.pdf`, 'dcs/dar-attachments/hr/another/01.pdf', 'dcs/archive/doc/active/01.pdf']) {
    h.dar.attachments[0].storagePath = path;
    assert.ok((await h.save()).code >= 400);
  }
  assert.equal(h.storage.deletes.length, 0);
});
