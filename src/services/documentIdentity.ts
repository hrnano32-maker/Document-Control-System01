import { httpsCallable } from 'firebase/functions';
import { firebaseFunctions } from '../lib/firebase';
import type { CurrentUserSession, DarRecord, MasterDocument } from '../types';
import { sameDarCorrectionValue } from '../utils/darCorrection';

type Fields = { docNo: string; docNameTh: string; docNameEn?: string };
const identity = (row: Fields) => ({
  docNo: row.docNo, docNameTh: row.docNameTh, docNameEn: row.docNameEn || '',
});

function editFor(before: Fields, after: Fields, index: number) {
  const original = identity(before);
  const edited = identity(after);
  if (edited.docNo !== original.docNo) edited.docNo = edited.docNo.trim().toUpperCase();
  if (edited.docNameTh !== original.docNameTh) edited.docNameTh = edited.docNameTh.trim();
  if (edited.docNameEn !== original.docNameEn) edited.docNameEn = edited.docNameEn.trim();
  if (!edited.docNo.trim() || !edited.docNameTh.trim()) throw new Error(`รายการที่ ${index + 1} กรุณาระบุรหัสและชื่อเอกสารภาษาไทย`);
  return { index, before: original, after: edited };
}

type Edit = ReturnType<typeof editFor>;
const changed = (edit: Edit) => !sameDarCorrectionValue('identity', edit.before, edit.after);
async function save(user: CurrentUserSession, source: DarRecord | MasterDocument, edits: Edit[], reason: string) {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC เท่านั้นที่แก้ไขรหัสหรือชื่อเอกสารได้');
  if (!reason.trim() || reason.trim().length > 1000) throw new Error('กรุณาระบุเหตุผลการแก้ไข ไม่เกิน 1,000 ตัวอักษร');
  if (!edits.length) throw new Error('ไม่มีรหัสหรือชื่อเอกสารที่เปลี่ยนแปลง');
  const origin = 'requestType' in source ? { kind: 'DAR', requestType: source.requestType }
    : { kind: 'MASTER', currentRevision: source.currentRevision, darReferenceId: source.darReferenceId || '' };
  await httpsCallable(firebaseFunctions, 'correctDocumentIdentity', { timeout: 120000 })({
    ...origin, id: source.id, status: source.status, edits, reason: reason.trim(),
  });
}

export const correctMasterIdentity = (user: CurrentUserSession, source: MasterDocument, values: Fields, reason: string) =>
  save(user, source, [editFor(source, values, 0)].filter(changed), reason);

type DarForm = Pick<DarRecord, 'docNo' | 'docNameTh' | 'docNameEn' | 'targetEffectiveDate' | 'previousEffectiveDate' |
  'currentRevision' | 'proposedRevision' | 'reasonForChange' | 'changeDetails' | 'additionalDocuments'>;

// Keep date, revision and row-structure edits on their existing validated path.
// Never silently discard other edits when the identity must be saved on the server.
export async function saveDarIdentityIfChanged(user: CurrentUserSession, source: DarRecord, values: DarForm, reason: string) {
  const before = [source, ...(source.additionalDocuments || [])];
  const after = [values, ...(values.additionalDocuments || [])];
  if (before.length !== after.length) return false;
  const edits = after.map((row, index) => editFor(before[index], row, index)).filter(changed);
  if (!edits.length) return false;
  const otherFields = ['targetEffectiveDate','previousEffectiveDate','currentRevision','proposedRevision','reasonForChange','changeDetails'] as const;
  const otherChanges = otherFields.some(k => !sameDarCorrectionValue(k, source[k], values[k])) ||
    (values.additionalDocuments || []).some((row, i) =>
      !sameDarCorrectionValue('additionalDocuments', [{ ...row, ...identity(before[i + 1]) }], [source.additionalDocuments![i]]));
  const codeChanged = edits.some(e => e.before.docNo !== e.after.docNo);
  if (otherChanges) {
    if (!['APPROVED', 'REGISTERED'].includes(source.status) && (source.requestType === 'NEW' || !codeChanged)) return false;
    throw new Error('กรุณาบันทึกรหัสและชื่อแยกจากการแก้ไขวันที่ เหตุผล หรือ Revision');
  }
  if (codeChanged && source.requestType !== 'NEW' && source.status !== 'REGISTERED') {
    const changes = edits.filter(e => e.before.docNo !== e.after.docNo).map(e => e.before.docNo + ' → ' + e.after.docNo);
    if (!window.confirm(`การแก้รหัสนี้จะเปลี่ยนรหัสใน Master List และใบ DAR ของฉบับปัจจุบันด้วย\n${changes.join('\n')}\nยืนยันการแก้ไขรหัสเอกสารเดิมหรือไม่`)) {
      throw new Error('ยกเลิกการแก้ไขรหัส ยังไม่ได้บันทึกข้อมูล');
    }
  }
  await save(user, source, edits, reason);
  return true;
}
