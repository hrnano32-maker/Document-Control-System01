// A corrected number is a lookup key. References to the original Master ID,
// archived PDFs, signed receipts and previous-revision snapshots stay intact.
const number = value => String(value ?? '').trim().toUpperCase();
const key = value => encodeURIComponent(number(value)).replace(/%/g, '_');
const revision = value => number(value).replace(/^REV\.?\s*/, '').replace(/^0+(?=\d+$)/, '');
const fields = ['docNo', 'docNameTh', 'docNameEn'];
const identity = row => Object.fromEntries(fields.map(k => [k, row[k] ?? '']));
const rows = dar => [dar, ...(dar.additionalDocuments || [])];
const validId = s => typeof s === 'string' && s.trim() && !s.includes('/') && s !== '.' && s !== '..' && !/^__.*__$/.test(s) && Buffer.byteLength(s) <= 1500;

async function masterIdForCode(db, code) {
  const id = key(code);
  const pointer = await db.collection('dcs_document_codes').doc(id).get();
  return pointer.data()?.masterId || id;
}

function createDocumentIdentityCorrection({ getFirestore, HttpsError }) {
  const fail = message => { throw new HttpsError('failed-precondition', message); };
  const stale = () => fail('ข้อมูลเอกสารเปลี่ยนแล้ว กรุณาปิดแล้วเปิดรายการใหม่ก่อนแก้ไข');
  const ensureUnique = dar => {
    const codes = rows(dar).map(row => key(row.docNo));
    if (new Set(codes).size !== codes.length) fail('มีรหัสเอกสารซ้ำในใบ DAR เดียวกัน');
  };
  return async request => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', 'กรุณาเข้าสู่ระบบ');
    const { kind, id, edits, reason, status, requestType, currentRevision, darReferenceId } = request.data || {};
    if (!['DAR', 'MASTER'].includes(kind) || !validId(id) || typeof reason !== 'string' || !reason.trim() || reason.length > 1000
      || !Array.isArray(edits) || !edits.length || edits.length > (kind === 'DAR' ? 6 : 1)) {
      throw new HttpsError('invalid-argument', 'กรุณาระบุเอกสารและเหตุผลการแก้ไขให้ครบ');
    }
    const db = getFirestore();
    return db.runTransaction(async tx => {
      const profile = (await tx.get(db.collection('users').doc(uid))).data();
      if (profile?.active !== true || profile.role !== 'DCC_ADMIN') throw new HttpsError('permission-denied', 'เฉพาะ DCC เท่านั้นที่แก้ไขรหัสหรือชื่อเอกสารได้');
      const now = new Date().toISOString();
      const masters = db.collection('dcs_documents'), codes = db.collection('dcs_document_codes');
      const darUpdates = new Map(), changes = [], writes = [], seen = new Set();
      const readDar = async darId => {
        if (!darUpdates.has(darId)) {
          const ref = db.collection('dcs_dars').doc(darId);
          darUpdates.set(darId, { ref, data: (await tx.get(ref)).data(), patch: {} });
        }
        return darUpdates.get(darId);
      };
      const editRow = (entry, index, patch) => {
        if (index === 0) Object.assign(entry.patch, patch);
        else {
          entry.patch.additionalDocuments ??= [...entry.data.additionalDocuments];
          entry.patch.additionalDocuments[index - 1] = { ...entry.data.additionalDocuments[index - 1], ...patch };
        }
      };
      const resolve = async code => {
        const lookupKey = key(code);
        if (!validId(lookupKey)) fail('รหัสเอกสารไม่ถูกต้องหรือยาวเกินไป');
        const pointer = (await tx.get(codes.doc(lookupKey))).data();
        return tx.get(masters.doc(pointer?.masterId || lookupKey));
      };
      const entry = kind === 'DAR' ? await readDar(id) : null;
      const source = entry ? entry.data : (await tx.get(masters.doc(id))).data();
      if (!source || source.status !== status || source.status === 'CANCELLED') stale();
      if (entry ? source.requestType !== requestType
        : source.currentRevision !== currentRevision || (source.darReferenceId || '') !== (darReferenceId || '')) stale();

      for (const edit of edits) {
        const { index, before, after } = edit || {};
        if (!Number.isInteger(index) || index < 0 || index > (entry ? 5 : 0) || seen.has(index) || !before || !after) fail('ลำดับเอกสารไม่ถูกต้อง');
        seen.add(index);
        const row = entry ? rows(source)[index] : source;
        if (!row || fields.some(k => (row[k] ?? '') !== before[k])) stale();
        if (fields.some(k => typeof after[k] !== 'string' || after[k].length > (k === 'docNo' ? 160 : 500)
          || /[\u0000-\u001f\u007f]/.test(after[k]))) fail('รหัสหรือชื่อเอกสารไม่ถูกต้อง');
        const next = Object.fromEntries(fields.map(k => [k, before[k] === after[k] ? before[k] : k === 'docNo' ? number(after[k]) : after[k].trim()]));
        if (!number(next.docNo) || !validId(key(next.docNo)) || !next.docNameTh.trim()) fail('กรุณาระบุรหัสเอกสารและชื่อภาษาไทย');
        const patch = Object.fromEntries(fields.filter(k => next[k] !== before[k]).map(k => [k, next[k]]));
        if (!Object.keys(patch).length) continue;

        const registered = !entry || source.status === 'REGISTERED';
        const correctExistingCode = !registered && source.requestType !== 'NEW' && !!patch.docNo;
        const masterSnap = !entry ? await tx.get(masters.doc(id)) : registered || correctExistingCode ? await resolve(row.docNo) : null;
        const master = masterSnap?.data();
        if (masterSnap && !master) fail(`ไม่พบทะเบียนเดิมของ ${row.docNo} กรุณาตรวจสอบ Master List`);
        // An open revision may still carry the former code after a Master
        // correction. Only permit bringing it in line with that SAME Master.
        const alignOnly = correctExistingCode && number(master.docNo) === number(next.docNo);
        if (master && number(master.docNo) !== number(row.docNo) && !alignOnly) stale();
        if (master && entry && registered && (master.darReferenceId !== id
          || revision(master.currentRevision) !== revision(index ? row.revision : source.proposedRevision || source.currentRevision))) {
          fail('ใบ DAR นี้ไม่ใช่ฉบับปัจจุบัน กรุณาแก้ไขจากทะเบียนฉบับล่าสุด');
        }
        if (correctExistingCode) {
          const department = d => ['QA','QC'].includes(d) ? 'QA/QC' : d;
          if (master.status !== 'ACTIVE' || department(master.ownerDept) !== department(source.requestDept)
            || (row.currentRevision && revision(row.currentRevision) !== revision(master.currentRevision))
            || (!index && source.previousRevision?.sourceDocumentId && source.previousRevision.sourceDocumentId !== masterSnap.id)) stale();
        }
        if (patch.docNo || (entry && !registered && source.requestType === 'NEW')) {
          const target = await resolve(next.docNo);
          const sameNumber = await tx.get(masters.where('docNo', '==', number(next.docNo)));
          if ((target.exists && target.id !== masterSnap?.id) || sameNumber.docs.some(doc => doc.id !== masterSnap?.id)) {
            fail(`รหัส ${next.docNo} มีใน Master List แล้ว ไม่สามารถใช้ซ้ำได้`);
          }
        }
        if (entry) editRow(entry, index, patch);
        if (master && !alignOnly) {
          // A proposal may have a new title. Only correct its existing code on
          // the prior Master until the proposed revision is registered.
          const masterPatch = correctExistingCode ? { docNo: next.docNo } : patch;
          if (masterPatch.docNo && key(next.docNo) !== masterSnap.id) {
            writes.push(() => tx.set(codes.doc(key(next.docNo)), { masterId: masterSnap.id }));
          }
          if (validId(master.darReferenceId) && (!entry || master.darReferenceId !== id)) {
            const linked = await readDar(master.darReferenceId);
            if (linked.data) {
              const matches = rows(linked.data).map((item, i) => number(item.docNo) === number(master.docNo) ? i : -1).filter(i => i >= 0);
              if (linked.data.status !== 'REGISTERED' || matches.length !== 1) fail('ตรวจสอบแถวในใบ DAR ที่เชื่อมกับทะเบียนไม่ได้');
              const linkedRow = rows(linked.data)[matches[0]];
              if (revision(matches[0] ? linkedRow.revision : linked.data.proposedRevision || linked.data.currentRevision) !== revision(master.currentRevision)) stale();
              editRow(linked, matches[0], masterPatch);
            }
          }
          if (masterPatch.docNo) {
            // Keep the existing reciprocal links for older renumbered Masters valid.
            for (const [link, back, label] of [
              ['previousDocumentId', 'supersededByDocumentId', 'supersededByDocNo'],
              ['supersededByDocumentId', 'previousDocumentId', 'previousDocNo'],
            ]) {
              if (!validId(master[link]) || !master.renumberedByDarId) continue;
              const related = await tx.get(masters.doc(master[link]));
              const other = related.data();
              if (other?.[back] === masterSnap.id && other.renumberedByDarId === master.renumberedByDarId &&
                number(other[label]) === number(master.docNo)) {
                writes.push(() => tx.update(related.ref, { [label]: next.docNo, updatedAt: now }));
              }
            }
          }
          writes.push(() => tx.update(masterSnap.ref, { ...masterPatch, updatedAt: now }));
          const distributions = await tx.get(db.collection('dcs_distributions').where('docId', '==', masterSnap.id));
          for (const dist of distributions.docs) {
            const data = dist.data();
            if (data.status === 'CANCELLED' || revision(data.revision) !== revision(master.currentRevision)
              || (data.darReferenceId && master.darReferenceId && data.darReferenceId !== master.darReferenceId)) continue;
            writes.push(() => tx.update(dist.ref, { ...masterPatch, updatedAt: now }));
            const details = Object.fromEntries(Object.entries(masterPatch).filter(([k]) => k !== 'docNameEn'));
            if (Object.keys(details).length) {
              for (const collection of ['dcs_copy_requests','dcs_document_returns']) {
                const pending = await tx.get(db.collection(collection).where('distributionId', '==', dist.id));
                for (const item of pending.docs) if (item.data().status === 'PENDING') {
                  writes.push(() => tx.update(item.ref, details));
                }
              }
            }
          }
        }
        changes.push({ index, masterId: masterSnap?.id || null, before: identity(row), after: next });
      }
      if (!changes.length) fail('ไม่มีรหัสหรือชื่อเอกสารที่เปลี่ยนแปลง');
      for (const { ref, data, patch } of darUpdates.values()) {
        if (!Object.keys(patch).length) continue;
        ensureUnique({ ...data, ...patch });
        writes.push(() => tx.update(ref, { ...patch, updatedAt: now }));
      }
      // No writes before the last read, including checks for collisions.
      for (const write of writes) write();
      const audit = db.collection('dcs_audit_logs').doc();
      tx.set(audit, {
        id: audit.id, timestamp: now, createdAt: now, actorUid: uid, actorDept: 'DCC',
        actor: profile.displayName || profile.username || 'DCC', actionType: 'DOCUMENT_IDENTITY_CORRECTED',
        docNo: changes[0].after.docNo, revision: source.proposedRevision || source.currentRevision || '',
        description: `DCC แก้ไขรหัส/ชื่อเอกสาร ${changes.map(c => c.before.docNo === c.after.docNo ? c.after.docNo : c.before.docNo + ' → ' + c.after.docNo).join(', ')} · ${reason.trim()}`,
        details: { kind, id, reason: reason.trim(), changes },
      });
      return { corrected: changes.length };
    });
  };
}

module.exports = { createDocumentIdentityCorrection, masterIdForCode };
