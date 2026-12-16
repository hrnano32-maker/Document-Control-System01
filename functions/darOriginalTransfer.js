const { createHash } = require('node:crypto');
const { getDarAttachments, isDarAttachmentPath, MAX_DAR_PDFS, MAX_PDF_BYTES } = require('./darAttachments');

// Only the Admin SDK can access this collection. Never use a path, generation
// or deletion request from the public DAR summary to purge an object.
const COLLECTION = 'dcs_dar_original_transfers';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const leaseMs = 15 * 60 * 1000;

function createDarOriginalTransfer({ getFirestore, getStorage, requireDcc, HttpsError }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const refs = (darId, index, transferId) => {
    if (typeof darId !== 'string' || !darId || darId.length > 100 || darId.includes('/')
      || !Number.isInteger(index) || index < 0 || index >= MAX_DAR_PDFS
      || typeof transferId !== 'string' || !/^[a-f0-9-]{36}$/i.test(transferId)) {
      fail('invalid-argument', 'ข้อมูลการดาวน์โหลดไม่ถูกต้อง');
    }
    const db = getFirestore();
    return {
      db, darRef: db.collection('dcs_dars').doc(darId),
      ref: db.collection(COLLECTION).doc(sha256(JSON.stringify([darId, index]))),
    };
  };

  function original(dar, darId, index) {
    const files = getDarAttachments(dar);
    const path = files[index]?.storagePath;
    if (!isDarAttachmentPath(path, darId, !dar.attachments?.length)
      || path.split('/').at(-1).startsWith('previous-upload-')
      || (dar.createdByUid && path.split('/')[2] !== dar.createdByUid)
      || (path.split('/').length === 4 && !dar.createdByUid)
      || files.filter(file => file.storagePath === path).length !== 1
      || dar.previousRevision?.attachments?.some(file => file.storagePath === path)) {
      fail('failed-precondition', 'ตรวจสอบเจ้าของไฟล์ต้นฉบับไม่ได้');
    }
    return path;
  }

  async function ensureReady(tx, db, dar, darId) {
    // Rejected requests can still be approved again. Keep their source files.
    if (dar.status === 'CANCELLED') return;
    if (dar.status === 'REGISTERED') {
      if (dar.requestType === 'OBSOLETE') return;
      // The automatic distribution must have its own sources before the
      // attachment is removed. Older DARs may have no automaticDistributionId.
      const matches = await tx.get(db.collection('dcs_distributions').where('darReferenceId', '==', darId));
      if (matches.docs.some(doc => doc.data().stampStatus === 'COMPLETED')) return;
    }
    fail('failed-precondition', 'กรุณารอให้ระบบเตรียมสำเนาแจกจ่ายเสร็จก่อนบันทึกต้นฉบับ');
  }

  async function start({ darId, index, transferId, uid, dar }) {
    const { db, ref, darRef } = refs(darId, index, transferId);
    const path = original(dar, darId, index);
    const bucket = getStorage().bucket();
    const [metadata] = await bucket.file(path).getMetadata();
    const generation = String(metadata.generation);
    if (!/^\d+$/.test(generation) || !(metadata.size > 0 && metadata.size < MAX_PDF_BYTES)
      || metadata.contentType !== 'application/pdf') fail('failed-precondition', 'ไฟล์ต้นฉบับไม่ใช่ PDF ที่รองรับ');
    const [bytes] = await bucket.file(path, { generation }).download();
    if (bytes.length !== Number(metadata.size) || bytes.subarray(0, 5).toString() !== '%PDF-') {
      fail('data-loss', 'ไฟล์ต้นฉบับไม่สมบูรณ์');
    }
    const digest = sha256(bytes);
    await db.runTransaction(async tx => {
      const [snapshot, current] = await Promise.all([tx.get(darRef), tx.get(ref)]);
      const latest = snapshot.data(), prior = current.data();
      if (!latest || original(latest, darId, index) !== path || latest.originalDownloads?.[index]
        || (prior && prior.status !== 'SAVING')) fail('failed-precondition', 'ดาวน์โหลดแล้วหรือไฟล์เปลี่ยนไป');
      if (prior && prior.expiresAt > Date.now()) fail('already-exists', 'DCC กำลังบันทึกไฟล์นี้ในอีกหน้าต่างหนึ่ง');
      await ensureReady(tx, db, latest, darId);
      tx.set(ref, { status: 'SAVING', darId, index, path, generation, uid, transferId, digest, expiresAt: Date.now() + leaseMs });
    });
    return bytes;
  }

  async function purge(job) {
    const { darId, index, path, generation, transferId } = job;
    const { db, ref, darRef } = refs(darId, index, transferId);
    // A replacement at the same path must survive a delayed cleanup.
    const file = getStorage().bucket().file(path, { preconditionOpts: { ifGenerationMatch: generation } });
    try { await file.delete(); }
    catch (error) { if (Number(error.code) !== 404) throw error; }
    await db.runTransaction(async tx => {
      const [current, snapshot] = await Promise.all([tx.get(ref), tx.get(darRef)]);
      if (current.data()?.status !== 'PURGE_PENDING' || current.data().transferId !== transferId) return;
      const deletedAt = new Date().toISOString();
      tx.update(ref, { status: 'DELETED', deletedAt });
      if (snapshot.exists) {
        tx.update(darRef, { [`originalDownloads.${index}`]: { downloadedAt: job.downloadedAt, deletedAt } });
      }
    });
    return { status: 'DELETED' };
  }

  async function tryPurge(job) {
    try { return await purge(job); }
    catch (error) {
      console.error('DAR_ORIGINAL_PURGE_PENDING', job.darId, job.index, error.code);
      return { status: 'PURGE_PENDING' };
    }
  }

  async function finish(request) {
    await requireDcc(request);
    const { darId, index, transferId, digest, cancel } = request.data || {};
    const { db, ref, darRef } = refs(darId, index, transferId);
    const result = await db.runTransaction(async tx => {
      const job = (await tx.get(ref)).data();
      if (!job || job.transferId !== transferId || job.uid !== request.auth.uid) fail('permission-denied', 'ไม่พบรายการบันทึกของคุณ');
      if (job.status !== 'SAVING') return job;
      if (cancel === true) {
        tx.delete(ref);
        return { status: 'CANCELLED' };
      }
      if (job.digest !== digest) fail('data-loss', 'ไฟล์ที่บันทึกไม่ตรงกับต้นฉบับออนไลน์');
      const dar = (await tx.get(darRef)).data();
      if (!dar || original(dar, darId, index) !== job.path) fail('failed-precondition', 'ไฟล์แนบเปลี่ยนไปแล้ว');
      await ensureReady(tx, db, dar, darId);
      const downloadedAt = new Date().toISOString();
      const pending = { ...job, status: 'PURGE_PENDING', downloadedAt };
      // Commit the receipt and the durable cleanup request BEFORE deleting.
      tx.set(ref, pending);
      tx.update(darRef, { [`originalDownloads.${index}`]: { downloadedAt } });
      const fileName = getDarAttachments(dar)[index].name || '';
      tx.set(db.collection('dcs_audit_logs').doc(), {
        timestamp: downloadedAt, createdAt: downloadedAt, actorDept: 'DCC', actorUid: job.uid,
        actor: request.auth.token?.name || `DCC (${job.uid})`, actionType: 'DAR_ORIGINAL_DOWNLOADED',
        docNo: dar.docNo || '', revision: dar.proposedRevision || '',
        description: `DCC บันทึกต้นฉบับ ${darId} ไฟล์ที่ ${index + 1} (${fileName}) ลงเครื่องแล้ว`,
        details: { darId, index, fileName },
      });
      return pending;
    });
    return result.status === 'PURGE_PENDING' ? tryPurge(result) : { status: result.status };
  }

  async function retry() {
    const queue = await getFirestore().collection(COLLECTION).where('status', '==', 'PURGE_PENDING').get();
    for (const doc of queue.docs) await tryPurge(doc.data());
  }

  return { start, finish, retry };
}

module.exports = { createDarOriginalTransfer };
