import {
  collection,
  doc,
  getDoc,
  getDocs,
  getDocFromServer,
  getDocsFromServer,
  writeBatch,
  onSnapshot,
  orderBy,
  query,
  where,
  runTransaction,
  type Transaction,
  setDoc,
  Timestamp,
  updateDoc,
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { deleteObject, getDownloadURL, ref, uploadBytes, uploadBytesResumable } from 'firebase/storage';
import { auth, db, firebaseFunctions, storage } from '../lib/firebase';
import type { AuditActionType, CopyReRequest, CurrentUserSession, DarCreateInput, DarPreviousRevision, DocumentReturnRequest, DarRecord, DcsAnnouncement, Department, DistributionReceipt, DistributionRecord, MasterDocument } from '../types';

import { readAuditEntry, type AuditTrailRow } from '../utils/auditTrail';
import { DEPARTMENTS } from '../types';
import { hasDistributionAllocation, getDistributionDownloadAccess, isReceiptTransferComplete } from '../utils/distributionAccess';
import { findExistingDistribution, canonicalDistributionDepartment } from '../utils/distributionReopen';
import { findConflictingCopyRequest } from '../utils/copyRequests';
import { getMasterRevisionHistory, revisionKey } from '../utils/masterRevisions';

import { MAX_DAR_PDFS, formatPdfSize, validateDarPdf, getDarAttachments } from '../utils/darAttachments';
import { originalFileName, pickOriginal, pickOriginalDirectory, writeAndVerify } from '../utils/darOriginal';
import { assertExistingDarMaster, identityWarnings, numberText, type DarIdentity } from '../utils/darIdentity';
import { getDarMasterRows, masterDocumentKey, planDarMasterRegistration } from '../utils/darMasterRegistration';
import { validateAdditionalCurrentRevisions } from '../utils/darRevisionDisplay';
import { DAR_CORRECTION_LABELS, sameDarCorrectionValue } from '../utils/darCorrection';
import { getSkippedRevisionFields } from '../utils/revisionHelper';

const DAY_MS = 24 * 60 * 60 * 1000;
const clean = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

const safeName = (name: string) => name.replace(/[^a-zA-Z0-9._-]/g, '_');

const dataUrlBlob = async (dataUrl: string): Promise<Blob> => {
  if (!dataUrl || !dataUrl.startsWith('data:')) throw new Error('ข้อมูลไฟล์แนบไม่ถูกต้อง กรุณาเลือกไฟล์ใหม่');
  const response = await fetch(dataUrl);
  if (!response.ok) throw new Error('ไม่สามารถอ่านข้อมูลไฟล์แนบได้');
  return response.blob();
};

export const subscribeCollection = <T,>(name: string, callback: (rows: T[]) => void) =>
  onSnapshot(query(collection(db, name), orderBy('createdAt', 'desc')), snap => {
    callback(snap.docs.map(item => item.data() as T));
  });

export const subscribeMasterDocuments = (user: CurrentUserSession, callback: (rows: MasterDocument[]) => void) => {
  const constraints = user.userRole === 'DCC_ADMIN'
    ? [orderBy('createdAt', 'desc')]
    : [where('ownerDept', '==', user.currentDept), orderBy('createdAt', 'desc')];
  return onSnapshot(query(collection(db, 'dcs_documents'), ...constraints), snap =>
    callback(snap.docs.map(item => item.data() as MasterDocument))
  );
};

// Full registry used only to build each department's automatic Master List.
// Visibility is narrowed in MasterListView to owned documents plus documents
// explicitly assigned to the signed-in department by a distribution record.
export const subscribeMasterListRegistry = (callback: (rows: MasterDocument[]) => void) =>
  onSnapshot(query(collection(db, 'dcs_documents'), orderBy('createdAt', 'desc')), snap =>
    callback(snap.docs.map(item => item.data() as MasterDocument))
  );

export const subscribeAudit = (callback: (rows: AuditTrailRow[]) => void) =>
  onSnapshot(query(collection(db, 'dcs_audit_logs'), orderBy('timestamp', 'desc')), snap => {
    callback(snap.docs.map(item => readAuditEntry(item.id, item.data())));
  });

export const subscribeDars = (
  user: CurrentUserSession, callback: (rows: DarRecord[], fromCache: boolean) => void, onError: (error: Error) => void,
) => {
  const constraints = user.userRole === 'DCC_ADMIN' ? [orderBy('createdAt', 'desc')] : [where('requestDept', '==', user.currentDept), orderBy('createdAt', 'desc')];
  return onSnapshot(query(collection(db, 'dcs_dars'), ...constraints), { includeMetadataChanges: true }, snap => {
    const rows = snap.docs.map(item => normalizeDarQaQc({ ...item.data(), id: item.id } as DarRecord))
      .filter(item => user.userRole === 'DCC_ADMIN' || item.status !== 'CANCELLED');
    callback(rows, snap.metadata.fromCache || snap.metadata.hasPendingWrites);
  }, onError);
};

const isLegacyQaQc = (value: unknown) => ['QA', 'QC', 'QA/QC'].includes(String(value));
const canonicalQaQc = (value: unknown): Department => isLegacyQaQc(value) ? 'QA/QC' : value as Department;

const normalizeDarQaQc = (dar: DarRecord): DarRecord => {
  if (!dar.distributionHolders?.some(holder => ['QA', 'QC'].includes(String(holder.dept)))) return dar;
  const holders: NonNullable<DarRecord['distributionHolders']> = [];
  for (const holder of dar.distributionHolders) {
    const dept = canonicalQaQc(holder.dept);
    const normalized = { ...holder, dept, position: String(holder.position || '').replace(/QA\/QC|QA|QC/g, 'QA/QC') };
    const existingIndex = holders.findIndex(item => item.dept === dept);
    if (existingIndex < 0) holders.push(normalized);
    else if (!holders[existingIndex].checked && normalized.checked) holders[existingIndex] = normalized;
  }
  return { ...dar, distributionHolders: holders };
};

const normalizeDistributionQaQc = (distribution: DistributionRecord): DistributionRecord => {
  if (!distribution.targetDepartments.some(dept => ['QA', 'QC'].includes(String(dept)))) return distribution;
  const targetDepartments = [...new Set(distribution.targetDepartments.map(canonicalQaQc))];
  const aliasTargets = distribution.targets.filter(target => isLegacyQaQc(target.dept));
  const chosenTarget = aliasTargets.find(target => target.isDownloaded)
    || aliasTargets.find(target => String(target.dept) === 'QA/QC')
    || aliasTargets[0];
  const targets: DistributionRecord['targets'] = [];
  for (const target of distribution.targets) {
    const dept = canonicalQaQc(target.dept);
    if (dept === 'QA/QC') {
      if (!targets.some(item => item.dept === 'QA/QC') && chosenTarget) targets.push({ ...chosenTarget, dept: 'QA/QC' });
    } else if (!targets.some(item => item.dept === dept)) targets.push({ ...target, dept });
  }
  const sourceReceipt = distribution.receipts?.['QA/QC']
    || (distribution.receipts as Record<string, DistributionReceipt> | undefined)?.QA
    || (distribution.receipts as Record<string, DistributionReceipt> | undefined)?.QC;
  const receipts = Object.fromEntries(Object.entries(distribution.receipts || {}).filter(([dept]) => !isLegacyQaQc(dept))) as Record<string, DistributionReceipt>;
  if (sourceReceipt) receipts['QA/QC'] = { ...sourceReceipt, dept: 'QA/QC' };
  const normalizeMap = <T,>(source?: Record<string, T>, chooseMax = false): Record<string, T> | undefined => {
    if (!source) return source;
    const output = Object.fromEntries(Object.entries(source).filter(([dept]) => !isLegacyQaQc(dept))) as Record<string, T>;
    const values = ['QA/QC', 'QA', 'QC'].map(key => source[key]).filter(value => value !== undefined);
    if (values.length) output['QA/QC'] = (chooseMax ? Math.max(...values.map(value => Number(value))) : values[0]) as T;
    return output;
  };
  const allDownloaded = targetDepartments.every(dept => isReceiptTransferComplete(receipts[dept]));
  return {
    ...distribution,
    targetDepartments,
    targets,
    receipts,
    allocationByDepartment: normalizeMap(distribution.allocationByDepartment, true) || {},
    departmentFiles: normalizeMap(distribution.departmentFiles),
    departmentFileLists: normalizeMap(distribution.departmentFileLists),
    departmentFileKeys: normalizeMap(distribution.departmentFileKeys),
    departmentFileKeyLists: normalizeMap(distribution.departmentFileKeyLists),
    departmentExpirationEpoch: normalizeMap(distribution.departmentExpirationEpoch, true),
    status: distribution.status === 'CANCELLED' ? 'CANCELLED' : allDownloaded ? 'COMPLETED' : 'IN_PROGRESS',
  };
};

export const subscribeDistributions = (user: CurrentUserSession, callback: (rows: DistributionRecord[], fromCache: boolean) => void, onError?: (error: Error) => void) => {
  // Do not order in Firestore: old records without createdAt must still be
  // visible in the mandatory pending list. Keep newest first in the client.
  const constraints = user.userRole === 'DCC_ADMIN' ? [] : [where('targetDepartments', 'array-contains', user.currentDept)];
  return onSnapshot(query(collection(db, 'dcs_distributions'), ...constraints), { includeMetadataChanges: true }, snap => {
    const rows = snap.docs.map(item => normalizeDistributionQaQc(item.data() as DistributionRecord))
      .sort((a, b) => String(b.distributedDate || '').localeCompare(String(a.distributedDate || '')) || String(b.id).localeCompare(String(a.id)));
    // DCC retains cancelled distributions for audit; recipients only see active allocations.
    callback(user.userRole === 'DCC_ADMIN' ? rows : rows.filter(dist => hasDistributionAllocation(dist, user.currentDept)), Boolean(snap.metadata.fromCache || snap.metadata.hasPendingWrites));
  }, onError);
};
export const subscribeCopyRequests = (user: CurrentUserSession, callback: (rows: CopyReRequest[], fromCache: boolean) => void, onError?: (error: Error) => void) => {
  const constraints = user.userRole === 'DCC_ADMIN' ? [] : [where('dept', '==', user.currentDept)];
  return onSnapshot(query(collection(db, 'dcs_copy_requests'), ...constraints), { includeMetadataChanges: true }, snap => callback(snap.docs.map(item => item.data() as CopyReRequest)
    .sort((a, b) => String(b.requestDate || '').localeCompare(String(a.requestDate || '')) || String(b.id).localeCompare(String(a.id))), Boolean(snap.metadata.fromCache || snap.metadata.hasPendingWrites)), onError);
};
export const subscribeAuditForUser = (user: CurrentUserSession, callback: (rows: AuditTrailRow[]) => void, onError: (error: { code: string }) => void) => {
  const constraints = user.userRole === 'DCC_ADMIN' ? [orderBy('timestamp', 'desc')] : [where('actorDept', '==', user.currentDept), orderBy('timestamp', 'desc')];
  return onSnapshot(query(collection(db, 'dcs_audit_logs'), ...constraints), snap => callback(snap.docs.map(item => readAuditEntry(item.id, item.data()))), onError);
};

export const subscribeAnnouncements = (user: CurrentUserSession, callback: (rows: DcsAnnouncement[]) => void) => {
  const constraints = user.userRole === 'DCC_ADMIN'
    ? [orderBy('createdAt', 'desc')]
    : [where('targetDepartments', 'array-contains', user.currentDept), orderBy('createdAt', 'desc')];
  return onSnapshot(query(collection(db, 'dcs_announcements'), ...constraints), snap =>
    callback(snap.docs.map(item => item.data() as DcsAnnouncement))
  );
};

export const createAnnouncementRecord = async (
  user: CurrentUserSession,
  input: Pick<DcsAnnouncement, 'title' | 'details' | 'category' | 'priority' | 'effectiveDate' | 'endDate' | 'targetDepartments' | 'requireAcknowledgement'>,
  files: File[],
) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC/Admin เท่านั้นที่สร้างประกาศได้');
  if (!input.title.trim() || !input.details.trim()) throw new Error('กรุณาระบุหัวข้อและรายละเอียดประกาศ');
  if (!input.targetDepartments.length) throw new Error('กรุณาเลือกหน่วยงานผู้รับอย่างน้อย 1 หน่วยงาน');
  if (input.endDate < input.effectiveDate) throw new Error('วันสิ้นสุดต้องไม่ก่อนวันที่มีผล');
  for (const file of files) {
    if (file.type !== 'application/pdf' || !file.name.toLowerCase().endsWith('.pdf')) throw new Error('ไฟล์แนบประกาศต้องเป็น PDF เท่านั้น');
    if (file.size > 25 * 1024 * 1024) throw new Error(`ไฟล์ ${file.name} มีขนาดเกิน 25 MB`);
    const header = new Uint8Array(await file.slice(0, 5).arrayBuffer());
    if (header.length !== 5 || header[0] !== 0x25 || header[1] !== 0x50 || header[2] !== 0x44 || header[3] !== 0x46 || header[4] !== 0x2d) throw new Error(`ไฟล์ ${file.name} ไม่ใช่ PDF ที่ถูกต้อง`);
  }
  const rowRef = doc(collection(db, 'dcs_announcements'));
  const attachments: DcsAnnouncement['attachments'] = [];
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const storagePath = `dcs/announcements/${rowRef.id}/${String(index + 1).padStart(2, '0')}-${safeName(file.name)}`;
    await uploadBytes(ref(storage, storagePath), file, { contentType: 'application/pdf' });
    attachments.push({ name: file.name, size: file.size, type: 'application/pdf', storagePath });
  }
  const now = new Date().toISOString();
  const record: DcsAnnouncement = clean({
    ...input,
    title: input.title.trim(),
    details: input.details.trim(),
    targetDepartments: [...new Set(input.targetDepartments)],
    id: rowRef.id,
    attachments,
    status: 'PUBLISHED',
    createdAt: now,
    createdBy: user.userName || 'DCC',
    createdByUid: user.uid,
    updatedAt: now,
    reads: {},
    acknowledgements: {},
  });
  await setDoc(rowRef, record);
  const notify = httpsCallable(firebaseFunctions, 'notifyAnnouncement');
  try { await notify({ announcementId: rowRef.id }); } catch (error) {
    console.warn('Announcement notification could not be sent', error);
    await updateDoc(rowRef, { notificationError: error instanceof Error ? error.message : 'ส่งแจ้งเตือนไม่สำเร็จ', updatedAt: new Date().toISOString() });
  }
  return rowRef.id;
};

export const updateAnnouncementRecord = async (
  user: CurrentUserSession,
  announcementId: string,
  updates: Pick<DcsAnnouncement, 'title' | 'details' | 'category' | 'priority' | 'effectiveDate' | 'endDate' | 'targetDepartments' | 'requireAcknowledgement'>,
) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC/Admin เท่านั้นที่แก้ไขประกาศได้');
  if (!updates.title.trim() || !updates.details.trim() || !updates.targetDepartments.length) throw new Error('ข้อมูลประกาศไม่ครบถ้วน');
  if (updates.endDate < updates.effectiveDate) throw new Error('วันสิ้นสุดต้องไม่ก่อนวันที่มีผล');
  await updateDoc(doc(db, 'dcs_announcements', announcementId), clean({ ...updates, title: updates.title.trim(), details: updates.details.trim(), targetDepartments: [...new Set(updates.targetDepartments)], updatedAt: new Date().toISOString() }));
};

export const cancelAnnouncementRecord = async (user: CurrentUserSession, announcementId: string, reason: string) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC/Admin เท่านั้นที่ยกเลิกประกาศได้');
  if (!reason.trim()) throw new Error('กรุณาระบุเหตุผลการยกเลิก');
  const now = new Date().toISOString();
  await updateDoc(doc(db, 'dcs_announcements', announcementId), clean({ status: 'CANCELLED', cancellationReason: reason.trim(), cancelledAt: now, cancelledBy: user.userName || 'DCC', updatedAt: now }));
};

export const recordAnnouncementActivity = async (user: CurrentUserSession, announcementId: string, kind: 'READ' | 'ACKNOWLEDGE') => {
  const activity = clean({ department: user.currentDept, uid: user.uid, userName: user.userName || user.currentDept, timestamp: new Date().toISOString() });
  const field = kind === 'READ' ? 'reads' : 'acknowledgements';
  await updateDoc(doc(db, 'dcs_announcements', announcementId), { [`${field}.${user.currentDept}`]: activity, updatedAt: new Date().toISOString() });
};

export const getAnnouncementAttachmentUrl = async (storagePath: string) => getDownloadURL(ref(storage, storagePath));

export const downloadAnnouncementAttachment = async (
  announcementId: string,
  fileIndex: number,
  onProgress?: (percent: number) => void,
): Promise<Blob> => {
  if (!auth.currentUser) throw new Error('กรุณาเข้าสู่ระบบใหม่');
  const token = await auth.currentUser.getIdToken(true);
  const endpoint = 'https://asia-southeast1-dar-online-form.cloudfunctions.net/downloadAnnouncementFile';
  const query = new URLSearchParams({ announcementId, index: String(fileIndex) });
  onProgress?.(1);
  return new Promise<Blob>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('GET', `${endpoint}?${query.toString()}`, true);
    request.responseType = 'blob';
    request.timeout = 120000;
    request.setRequestHeader('Authorization', `Bearer ${token}`);
    request.onprogress = event => {
      if (event.lengthComputable && event.total > 0) onProgress?.(Math.max(2, Math.min(99, Math.round((event.loaded / event.total) * 100))));
    };
    request.onload = () => {
      if (request.status >= 200 && request.status < 300 && request.response instanceof Blob) {
        onProgress?.(100);
        resolve(request.response);
        return;
      }
      if (request.status === 401) reject(new Error('เซสชันหมดอายุ กรุณาออกจากระบบแล้วเข้าสู่ระบบใหม่'));
      else if (request.status === 403) reject(new Error('บัญชีนี้ไม่มีสิทธิ์ดาวน์โหลดไฟล์ประกาศ'));
      else if (request.status === 404) reject(new Error('ไม่พบไฟล์ประกาศในระบบ กรุณาให้ DCC แนบไฟล์ใหม่'));
      else reject(new Error(`ดาวน์โหลดไม่สำเร็จ (HTTP ${request.status || 'unknown'})`));
    };
    request.onerror = () => reject(new Error('ไม่สามารถเชื่อมต่อบริการดาวน์โหลดได้'));
    request.ontimeout = () => reject(new Error('ดาวน์โหลดเกิน 2 นาที ระบบยกเลิกแล้ว กรุณาลองใหม่'));
    request.send();
  });
};

const actorFields = (user: CurrentUserSession) => ({
  actor: `${user.userName} (${user.currentDept})`,
  actorDept: user.currentDept,
  actorUid: user.uid,
});

export const writeAudit = async (
  user: CurrentUserSession,
  actionType: AuditActionType,
  docNo: string,
  revision: string,
  description: string,
  details?: Record<string, unknown>,
) => {
  const logRef = doc(collection(db, 'dcs_audit_logs'));
  const entry = clean({
    id: logRef.id,
    timestamp: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    ...actorFields(user),
    actionType,
    docNo,
    revision,
    description,
    details: details || {},
  });
  await setDoc(logRef, entry);
};

const nextNumber = async (kind: 'dar' | 'distribution' | 'request') => {
  const year = new Date().getFullYear();
  const counterRef = doc(db, 'dcs_counters', `${kind}-${year}`);
  return runTransaction(db, async tx => {
    const snapshot = await tx.get(counterRef);
    const next = (snapshot.data()?.value || 0) + 1;
    tx.set(counterRef, { value: next, kind, year, updatedAt: new Date().toISOString() });
    return next;
  });
};

export const validateDarEffectiveDates = (input: Pick<DarRecord, 'requestType' | 'targetEffectiveDate' | 'previousEffectiveDate' | 'additionalDocuments'>) => {
  const validDate = (value?: string) => {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value + 'T00:00:00Z');
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };
  if (!validDate(input.targetEffectiveDate)) throw new Error('กรุณาระบุวันที่มีผลของเอกสารฉบับใหม่ให้ถูกต้อง');
  if (input.requestType === 'NEW') return;
  const rows = [{ previousEffectiveDate: input.previousEffectiveDate }, ...(input.additionalDocuments || [])];
  rows.forEach((row, index) => {
    if (!validDate(row.previousEffectiveDate)) throw new Error('รายการที่ ' + (index + 1) + ': กรุณาระบุวันที่เอกสารเดิมบังคับใช้ให้ถูกต้อง');
    if (row.previousEffectiveDate! >= input.targetEffectiveDate) throw new Error('รายการที่ ' + (index + 1) + ': วันที่ฉบับใหม่ต้องอยู่หลังวันที่เอกสารเดิมบังคับใช้ กรุณาตรวจสอบว่าสลับวันที่หรือไม่');
  });
};

// Surface the failing operation without discarding the user's form or hiding the Firebase code.
const darSubmissionStep = async <T,>(stage: string, operation: () => Promise<T>): Promise<T> => {
  try { return await operation(); }
  catch (error) {
    const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : '';
    if (code === 'permission-denied' || code === 'storage/unauthorized') {
      throw new Error(`ส่ง DAR ไม่สำเร็จ — ${stage}: ระบบปฏิเสธสิทธิ์ (${code}) กรุณาแจ้ง DCC พร้อมข้อความนี้ ข้อมูลในฟอร์มยังอยู่`);
    }
    if (code === 'unauthenticated' || code === 'storage/unauthenticated') {
      throw new Error('การเข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่ก่อนส่ง DAR');
    }
    throw error;
  }
};

// A spelling correction never moves the Master or its archive. Resolve the
// displayed number to the existing ID, including in registration transactions.
async function readMasterByKey(key: string, tx?: Transaction): Promise<MasterDocument | undefined> {
  const read = (collectionName: string, id: string) => {
    const ref = doc(db, collectionName, id);
    return tx ? tx.get(ref) : getDocFromServer(ref);
  };
  const direct = await read('dcs_documents', key);
  if (direct.exists()) return { ...direct.data(), id: key } as MasterDocument;
  const pointer = await read('dcs_document_codes', key);
  const id = pointer.exists() && pointer.data()?.masterId;
  if (!id) return undefined;
  const master = await read('dcs_documents', id);
  if (!master.exists()) throw new Error('ไม่พบทะเบียนที่เชื่อมกับรหัสนี้ กรุณาติดต่อ DCC');
  return { ...master.data(), id } as MasterDocument;
}

async function readMasters(tx: Transaction, rows: { key: string }[]) {
  return Object.fromEntries(await Promise.all(rows.map(async ({ key }) =>
    [key, await readMasterByKey(key, tx)] as const)));
}

// Re-read the registry before the requester submits or DCC approves. A title
// match is advisory; only an existing number can identify a revision.
export async function checkDarIdentityForAction(input: DarIdentity, confirm?: (message: string) => Promise<boolean> | boolean) {
  const rows = [input, ...(input.additionalDocuments || [])];
  const catalog: MasterDocument[] = input.requestType === 'NEW'
    ? (await getDocsFromServer(collection(db, 'dcs_documents'))).docs.map(doc => ({ ...doc.data(), id: doc.id } as MasterDocument))
    : (await Promise.all(rows.map(row => readMasterByKey(masterDocumentKey(row.docNo))))).filter((doc): doc is MasterDocument => !!doc);
  for (const row of rows) {
    const master = catalog.find(doc => numberText(doc.docNo) === numberText(row.docNo));
    if (input.requestType === 'NEW') {
      if (master || catalog.some(doc => doc.id === masterDocumentKey(row.docNo))) throw new Error(`รหัส ${row.docNo} มีใน Master List แล้ว หากเป็นเอกสารเดิมให้เลือก “ขอแก้ไข” และใช้รหัสเดิม`);
    } else assertExistingDarMaster(row, input.requestDept, master);
  }
  const warnings = identityWarnings(input, catalog);
  // A completely new title and number cannot reliably be matched by text.
  // Require the human declaration even when an existing registry has no candidate.
  if (input.requestType === 'NEW' && catalog.length && !warnings.length) {
    warnings.push('ไม่พบรหัสหรือชื่อใกล้เคียงใน Master List กรุณาตรวจว่าเป็นเอกสารใหม่จริง ไม่ใช่เอกสารที่เคยขึ้นทะเบียนแล้วเปลี่ยนชื่อหรือหมายเลข');
  }
  if (warnings.length) {
    if (!confirm || !await confirm(warnings.join('\n\n'))) throw new Error('ยังไม่ได้ดำเนินการ กรุณาตรวจสอบเอกสารเดิมใน Master List ก่อน');
  }
}

export const createDarRecord = async (user: CurrentUserSession, input: DarCreateInput, onProgress?: (message: string, percent: number) => void, confirmIdentity?: (message: string) => Promise<boolean> | boolean) => {
  getSkippedRevisionFields(input.requestType, input.isSkippedRevision === true, input.skippedRevisionReason || '');
  validateDarEffectiveDates(input);
  validateAdditionalCurrentRevisions(input);
  getDarMasterRows({ ...input, id: '', status: 'PENDING_REVIEW', requestDate: '' } as DarRecord);
  if (input.requestDept !== user.currentDept && user.userRole !== 'DCC_ADMIN') throw new Error('ไม่มีสิทธิ์สร้าง DAR แทนหน่วยงานอื่น');
  if (!input.requesterName?.trim() || !input.requesterSignature) throw new Error('ต้องระบุผู้ยื่นคำขอและลงลายเซ็นให้ครบก่อนส่ง DAR');
  if (!input.deptApproverName?.trim() || !input.deptApproverTitle?.trim() || !input.deptApproverDate || !input.deptApproverSignature) throw new Error('ต้องระบุชื่อ ตำแหน่ง วันที่ และลายเซ็นผู้อนุมัติในหน่วยงานให้ครบก่อนส่ง DAR');
  if (user.userRole !== 'DCC_ADMIN' && input.distributionHolders?.some(item => item.checked && ['QMR', 'Customer Rep'].includes(item.dept))) throw new Error('เฉพาะ DCC เท่านั้นที่เลือกแจกจ่ายให้ QMR และ Customer Rep ได้');
  if (!input.distributionHolders?.some(item => item.checked)) throw new Error('ต้องระบุหน่วยงานผู้รับเอกสารอย่างน้อย 1 หน่วยงาน');
  const inputFiles = input.attachments ?? (input.attachmentFileDataUrl && input.attachmentFileName ? [{
    name: input.attachmentFileName, size: input.attachmentFileSize || '', type: input.attachmentFileType || '', dataUrl: input.attachmentFileDataUrl,
  }] : []);
  if (!inputFiles.length || inputFiles.length > MAX_DAR_PDFS) throw new Error(`กรุณาแนบ PDF 1–${MAX_DAR_PDFS} ไฟล์ก่อนส่ง DAR`);
  // Validate the entire selection before allocating a DAR number or uploading any file.
  const files: Array<{ name: string; blob: Blob }> = [];
  for (const file of inputFiles) {
    const blob = 'file' in file && file.file ? file.file : file.dataUrl ? await dataUrlBlob(file.dataUrl) : null;
    if (!blob) throw new Error(`${file.name}: ไม่พบเนื้อหาไฟล์ PDF`);
    await validateDarPdf(blob, file.name, file.type);
    files.push({ name: file.name, blob });
  }
  const previousFiles: Array<{ name: string; blob: Blob }> = [];
  if (input.requestType === 'REVISION') {
    if ((input.previousAttachments || []).length > MAX_DAR_PDFS) throw new Error('แนบ PDF ฉบับเดิมได้ไม่เกิน 20 ไฟล์');
    for (const file of input.previousAttachments || []) {
      const blob = file.file || (file.dataUrl ? await dataUrlBlob(file.dataUrl) : null);
      if (!blob) throw new Error(`${file.name}: ไม่พบไฟล์ PDF ฉบับเดิม`);
      await validateDarPdf(blob, file.name, file.type);
      previousFiles.push({ name: file.name, blob });
    }
  }
  onProgress?.('กำลังตรวจสิทธิ์ผู้ยื่นและออกเลขที่ DAR', 0);
  if (!auth.currentUser || auth.currentUser.uid !== user.uid) throw new Error('บัญชีเข้าสู่ระบบไม่ตรงกับหน้าฟอร์ม กรุณาเข้าสู่ระบบใหม่');
  const profileSnapshot = await darSubmissionStep('ตรวจสิทธิ์บัญชีผู้ยื่น', () => getDocFromServer(doc(db, 'users', user.uid)));
  if (!profileSnapshot.exists() || profileSnapshot.data().active !== true) throw new Error('บัญชียังไม่ได้รับอนุมัติหรือถูกปิดใช้งาน กรุณาติดต่อ DCC');
  const profile = profileSnapshot.data();
  if (profile.role !== 'DCC_ADMIN' && profile.department !== input.requestDept) {
    throw new Error(`หน่วยงานในบัญชีคือ ${profile.department} แต่ใบ DAR ระบุ ${input.requestDept} กรุณาตรวจหน่วยงานผู้ขอ หรือเข้าสู่ระบบใหม่หลัง DCC เปลี่ยนชื่อแผนก`);
  }
  await checkDarIdentityForAction(input, confirmIdentity);
  const seq = await darSubmissionStep('ออกเลขที่ DAR', () => nextNumber('dar'));
  const year = new Date().getFullYear();
  const id = `DAR-${year}-${String(seq).padStart(4, '0')}`;
  const createdAt = new Date().toISOString();
  const { attachments: uploadInputs, previousAttachments, useMasterPrevious, attachmentFileDataUrl: legacyDataUrl, ...fields } = input;
  const normalizedAdditionalDocuments = input.additionalDocuments?.map(row => ({ ...row, currentRevision: input.requestType === 'NEW' ? 'N/A' : (row.currentRevision || '').trim() }));
  const record: DarRecord & { createdAt: string; createdByUid: string } = clean({
    ...fields,
    ...(normalizedAdditionalDocuments ? { additionalDocuments: normalizedAdditionalDocuments } : {}),
    attachments: [],
    createdByUid: user.uid,
    id,
    requestDate: createdAt.slice(0, 10),
    status: 'PENDING_REVIEW',
    createdAt,
  });
  const uploadFiles = [...files.map(file => ({ ...file, previous: false })), ...previousFiles.map(file => ({ ...file, previous: true }))];
  const previousUploaded: DarPreviousRevision['attachments'] = [];
  const totalBytes = uploadFiles.reduce((sum, file) => sum + file.blob.size, 0);
  let uploadedBytes = 0;
  for (let index = 0; index < uploadFiles.length; index++) {
    const file = uploadFiles[index];
    // Index prefixes preserve same-named PDFs instead of overwriting an earlier file.
    const path = `dcs/dar-attachments/${user.uid}/${id}/${file.previous ? 'previous-upload-' : ''}${String(index + 1).padStart(2, '0')}-${safeName(file.name)}`;
    await darSubmissionStep(`อัปโหลด PDF ${index + 1}/${uploadFiles.length}: ${file.name}`, () => new Promise<void>((resolve, reject) => {
      const task = uploadBytesResumable(ref(storage, path), file.blob, { contentType: 'application/pdf' });
      task.on('state_changed', snapshot => {
        const percent = Math.min(95, Math.round((uploadedBytes + snapshot.bytesTransferred) / totalBytes * 95));
        onProgress?.(`กำลังอัปโหลด${file.previous ? "ฉบับเดิม" : "ฉบับใหม่"} ${index + 1}/${uploadFiles.length}: ${file.name}`, percent);
      }, reject, () => resolve());
    }));
    uploadedBytes += file.blob.size;
    const attachment = { name: file.name, size: formatPdfSize(file.blob.size), type: 'application/pdf', storagePath: path };
    if (file.previous) previousUploaded.push({ ...attachment, source: 'UPLOAD' });
    else record.attachments!.push(attachment);
  }
  if (input.requestType === 'REVISION') {
    onProgress?.('กำลังตรวจและเก็บเอกสาร Rev. ก่อนหน้า อาจใช้เวลาตามจำนวนไฟล์', 96);
    const prepared = await darSubmissionStep('จัดเก็บ PDF ฉบับเดิม', () => httpsCallable<unknown, DarPreviousRevision>(firebaseFunctions, 'prepareDarPreviousRevision', { timeout: 540000 })({
      darId: id, docNo: input.docNo, revision: input.currentRevision, useMaster: useMasterPrevious !== false, uploadedAttachments: previousUploaded,
    }));
    record.previousRevision = prepared.data;
  }
  const first = record.attachments![0];
  Object.assign(record, { attachmentFileName: first.name, attachmentFileSize: first.size, attachmentFileType: first.type, attachmentStoragePath: first.storagePath });
  onProgress?.('อัปโหลดครบแล้ว กำลังบันทึกใบ DAR', 97);
  const auditRef = doc(collection(db, 'dcs_audit_logs'));
  const batch = writeBatch(db);
  batch.set(doc(db, 'dcs_dars', id), record);
  batch.set(auditRef, clean({
    id: auditRef.id, timestamp: createdAt, createdAt, ...actorFields(user),
    actionType: 'DAR_CREATED', docNo: record.docNo, revision: record.proposedRevision,
    description: `สร้างคำขอ ${id} และส่งถึง DCC`, details: { darId: id },
  }));
  await darSubmissionStep('บันทึกใบ DAR และประวัติ', () => batch.commit());
  onProgress?.('บันทึกใบ DAR และไฟล์แนบครบแล้ว', 100);
  return id;
};

export const patchDarRecord = async (id: string, updates: Partial<DarRecord>) => {
  await updateDoc(doc(db, 'dcs_dars', id), clean({ ...updates, updatedAt: new Date().toISOString() }));
};

export const correctDarRecord = async (
  user: CurrentUserSession,
  dar: DarRecord,
  updates: Pick<DarRecord, 'docNo' | 'docNameTh' | 'docNameEn' | 'targetEffectiveDate' | 'previousEffectiveDate' | 'reasonForChange' | 'changeDetails' | 'currentRevision' | 'proposedRevision' | 'additionalDocuments'>,
  correctionReason: string,
) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC เท่านั้นที่แก้ไขข้อมูล DAR ได้');
  if (dar.status === 'CANCELLED') throw new Error('ไม่สามารถแก้ไข DAR ที่ยกเลิกแล้ว');
  if (!correctionReason.trim()) throw new Error('กรุณาระบุเหตุผลที่ DCC แก้ไขข้อมูล');
  const corrected = {
    currentRevision: dar.requestType === 'NEW' ? 'N/A' : updates.currentRevision.trim(),
    proposedRevision: updates.proposedRevision.trim(),
    additionalDocuments: (updates.additionalDocuments || []).map(row => ({ ...row, docNo: row.docNo.trim().toUpperCase(), docNameTh: row.docNameTh.trim(), docNameEn: (row.docNameEn || '').trim(), revision: row.revision.trim(), reason: row.reason.trim() })),
    docNo: updates.docNo.trim().toUpperCase(),
    docNameTh: updates.docNameTh.trim(),
    docNameEn: updates.docNameEn.trim(),
    targetEffectiveDate: updates.targetEffectiveDate,
    previousEffectiveDate: dar.requestType === 'NEW' ? '' : (updates.previousEffectiveDate || ''),
    reasonForChange: updates.reasonForChange.trim(),
    changeDetails: updates.changeDetails.trim(),
  };
  const detailsOnly = dar.status === 'APPROVED' || dar.status === 'REGISTERED';
  if (!detailsOnly && dar.requestType !== 'NEW' && (numberText(dar.docNo) !== corrected.docNo ||
    (dar.additionalDocuments || []).length !== corrected.additionalDocuments.length ||
    corrected.additionalDocuments.some((row, i) => row.docNo !== numberText(dar.additionalDocuments![i].docNo)))) {
    throw new Error('ใบ DAR แก้ไข/ยกเลิกที่ยื่นแล้วไม่อนุญาตให้เปลี่ยนหมายเลข เพิ่ม หรือลบรายการเอกสาร');
  }
  if (!detailsOnly && dar.requestType !== 'NEW') {
    corrected.docNo = dar.docNo;
    corrected.additionalDocuments.forEach((row, i) => { row.docNo = dar.additionalDocuments![i].docNo; });
  }
  if (detailsOnly) {
    // Keep identity fields byte-for-byte; legacy names may contain spaces or lowercase.
    for (const key of ['docNo', 'docNameTh', 'docNameEn', 'currentRevision', 'proposedRevision'] as const) {
      if (!sameDarCorrectionValue(key, updates[key], dar[key])) {
        throw new Error('DAR ที่อนุมัติแล้วแก้ไขได้เฉพาะวันที่และเหตุผล');
      }
    }
    // For an approved DAR, permit only previous-effective-date corrections
    // in existing rows; document identity and row order remain immutable.
    const originalRows = dar.additionalDocuments || [];
    const requestedRows = updates.additionalDocuments || [];
    const withoutDates = (rows: typeof originalRows) => rows.map(row => ({ ...row, previousEffectiveDate: '' }));
    if (!sameDarCorrectionValue('additionalDocuments', withoutDates(requestedRows), withoutDates(originalRows))) {
      throw new Error('DAR ที่อนุมัติแล้วแก้ไขรายการเพิ่มเติมได้เฉพาะวันที่เอกสารเดิม');
    }
    const correctedRows = originalRows.map((row, index) => (row.previousEffectiveDate || '') === (requestedRows[index].previousEffectiveDate || '')
      ? row : { ...row, previousEffectiveDate: requestedRows[index].previousEffectiveDate || '' });
    Object.assign(corrected, {
      docNo: dar.docNo, docNameTh: dar.docNameTh, docNameEn: dar.docNameEn || '',
      currentRevision: dar.currentRevision, proposedRevision: dar.proposedRevision,
      additionalDocuments: correctedRows,
    });
  }
  // Only fields the editor changed belong in this correction. Unrelated live
  // updates must neither block the save nor be overwritten by the older form.
  const editedKeys = (Object.keys(corrected) as (keyof typeof corrected)[]).filter(key =>
    !sameDarCorrectionValue(key, updates[key], dar[key])
    && !sameDarCorrectionValue(key, corrected[key], dar[key]),
  );
  if (!editedKeys.length) throw new Error('ไม่มีข้อมูลที่เปลี่ยนแปลง');
  const darRef = doc(db, 'dcs_dars', dar.id);
  const auditRef = doc(collection(db, 'dcs_audit_logs'));
  await runTransaction(db, async tx => {
    const snap = await tx.get(darRef);
    if (!snap.exists()) throw new Error('ไม่พบใบ DAR');
    const latest = snap.data() as DarRecord;
    if (latest.status !== dar.status || latest.status === 'CANCELLED') {
      throw new Error('สถานะ DAR เปลี่ยนแล้ว กรุณารีเฟรช');
    }
    if (latest.requestType !== dar.requestType) throw new Error('ประเภทคำขอ DAR เปลี่ยนแล้ว กรุณาปิดและเปิดใหม่ก่อนบันทึก');
    const conflicts = editedKeys.filter(key =>
      !sameDarCorrectionValue(key, latest[key], dar[key])
      && !sameDarCorrectionValue(key, latest[key], corrected[key]),
    );
    if (conflicts.length) {
      throw new Error(`ข้อมูลที่กำลังแก้ไขถูกเปลี่ยนจากหน้าจออื่น: ${conflicts.map(key => DAR_CORRECTION_LABELS[key]).join(', ')} กรุณาปิดและเปิดใบ DAR ใหม่เพื่อตรวจสอบก่อนบันทึก`);
    }
    const changes: Record<string, { before: unknown; after: unknown }> = {};
    for (const key of editedKeys) {
      if (!sameDarCorrectionValue(key, latest[key], corrected[key])) changes[key] = { before: latest[key] ?? (key === 'additionalDocuments' ? [] : ''), after: corrected[key] };
    }
    // A transaction retry may observe that the same correction is already saved.
    if (!Object.keys(changes).length) return;
    const changedFields = Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, value.after]));
    const merged = { ...latest, ...changedFields } as DarRecord;
    if (!detailsOnly) {
      if (!merged.docNo || !merged.docNameTh) throw new Error('กรุณาระบุรหัสและชื่อเอกสาร');
      if (!merged.currentRevision || !merged.proposedRevision) throw new Error('กรุณาระบุ Revision ให้ครบ');
      const rows = merged.additionalDocuments || [];
      if (rows.length > 5 || rows.some(row => !row.docNo || !row.docNameTh || !row.revision || !row.reason)) throw new Error('กรุณากรอกข้อมูลรายการเพิ่มเติมให้ครบ และไม่เกิน 5 รายการ');
      const masterRows = getDarMasterRows(merged);
      if (merged.requestType === 'NEW' && (changes.docNo || changes.additionalDocuments)) {
        const originalCodes = new Set([latest, ...(latest.additionalDocuments || [])].map(row => masterDocumentKey(row.docNo)));
        for (const row of masterRows) {
          if (!originalCodes.has(row.key) && await readMasterByKey(row.key, tx)) throw new Error(`รหัส ${row.docNo} มีใน Master List แล้ว`);
        }
      }
    }
    if (latest.previousRevision && (merged.docNo !== latest.docNo || merged.currentRevision !== latest.currentRevision)) throw new Error('รหัสเอกสารหรือ Rev. เดิมอ้างอิงไฟล์ฉบับเดิมที่เก็บไว้แล้ว ไม่สามารถเปลี่ยนให้ไม่ตรงกับไฟล์ได้');
    if (!merged.reasonForChange) throw new Error('กรุณาระบุเหตุผลการดำเนินการ');
    validateDarEffectiveDates(merged);
    const now = new Date().toISOString();
    tx.update(darRef, clean({ ...changedFields, updatedAt: now }));
    tx.set(auditRef, clean({
      id: auditRef.id, timestamp: now, createdAt: now, ...actorFields(user),
      actionType: 'DAR_REVIEWED', docNo: merged.docNo,
      revision: merged.proposedRevision,
      description: `DCC แก้ไขข้อมูลใบ DAR ${dar.id}: ${correctionReason.trim()}`,
      details: { darId: dar.id, correctionReason: correctionReason.trim(), changes },
    }));
  });
};

export const reviewDarRecord = async (user: CurrentUserSession, dar: DarRecord, status: 'APPROVED' | 'REJECTED' | 'UNDER_REVIEW', remarks: string) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC เท่านั้นที่ตรวจสอบ DAR ได้');
  const patch = { status, dccReviewer: user.userName, dccReviewDate: new Date().toISOString().slice(0, 10), dccRemarks: remarks };
  if (status !== 'APPROVED') await patchDarRecord(dar.id, patch);
  else {
    const darRef = doc(db, 'dcs_dars', dar.id);
    await runTransaction(db, async tx => {
      const snapshot = await tx.get(darRef);
      if (!snapshot.exists()) throw new Error('ไม่พบใบ DAR');
      const live = { ...snapshot.data(), id: dar.id } as DarRecord;
      if (!['PENDING_REVIEW','UNDER_REVIEW'].includes(live.status) || live.status !== dar.status || live.requestType !== dar.requestType ||
        live.requestDept !== dar.requestDept || live.targetEffectiveDate !== dar.targetEffectiveDate ||
        !sameDarCorrectionValue('additionalDocuments', getDarMasterRows(live), getDarMasterRows(dar))) throw new Error('ข้อมูล DAR เปลี่ยน กรุณาเปิดใบ DAR ใหม่เพื่อตรวจสอบ');
      if (!live.requesterSignature || !live.deptApproverSignature) throw new Error('ลายเซ็นผู้ยื่นและผู้อนุมัติในหน่วยงานยังไม่ครบ');
      const masters = await readMasters(tx, getDarMasterRows(live));
      const now = new Date().toISOString();
      planDarMasterRegistration({ ...live, status:'APPROVED' }, masters, user.userName, now, 'register');
      tx.update(darRef, { ...patch, updatedAt:now });
    });
  }
  await writeAudit(user, 'DAR_REVIEWED', dar.docNo, dar.proposedRevision, `ตรวจสอบ ${dar.id}: ${status}`, { remarks });
};

export const cancelDarRecord = async (user: CurrentUserSession, dar: DarRecord, reason: string) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC เท่านั้นที่ยกเลิก DAR ที่อนุมัติแล้วได้');
  if (dar.status !== 'APPROVED') throw new Error('ยกเลิกแบบเก็บประวัติได้เฉพาะ DAR ที่อนุมัติแล้ว');
  const cancellationReason = reason.trim();
  if (!cancellationReason) throw new Error('กรุณาระบุเหตุผลการยกเลิก');
  const cancelledAt = new Date().toISOString();
  await updateDoc(doc(db, 'dcs_dars', dar.id), clean({ status: 'CANCELLED', cancelledAt, cancelledBy: user.userName, cancelledByUid: user.uid, cancellationReason, updatedAt: cancelledAt }));
  await writeAudit(user, 'DAR_CANCELLED', dar.docNo, dar.proposedRevision, `ยกเลิกคำขอ ${dar.id}: ${cancellationReason}`, { darId: dar.id, previousStatus: dar.status });
};

export const deleteDarDraftRecord = async (user: CurrentUserSession, dar: DarRecord) => {
  if (!['PENDING_REVIEW', 'UNDER_REVIEW', 'REJECTED'].includes(dar.status)) throw new Error('DAR สถานะนี้ไม่สามารถลบได้');
  if (user.userRole !== 'DCC_ADMIN' && user.currentDept !== dar.requestDept) throw new Error('ไม่มีสิทธิ์ลบ DAR ของแผนกอื่น');
  await httpsCallable<{ darId: string }, { deleted: boolean }>(firebaseFunctions, 'deleteDarDraft')({ darId: dar.id });
};

const documentKey = masterDocumentKey;

export const registerDarRecord = async (user: CurrentUserSession, dar: DarRecord, links: Record<string, string> = {}) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC เท่านั้นที่ขึ้นทะเบียนเอกสารได้');
  if (Object.keys(links).length) throw new Error('ไม่อนุญาตให้เปลี่ยนหมายเลขเอกสารผ่านใบ DAR ขอแก้ไข');
  const openedRows = getDarMasterRows(dar);
  const darRef = doc(db, 'dcs_dars', dar.id);
  const registrationResult = await runTransaction(db, async tx => {
    const darSnap = await tx.get(darRef);
    if (!darSnap.exists()) throw new Error('ไม่พบใบ DAR');
    const currentDar = { ...darSnap.data(), id: dar.id } as DarRecord;
    const rows = getDarMasterRows(currentDar);
    if (currentDar.requestType !== dar.requestType || currentDar.requestDept !== dar.requestDept || currentDar.targetEffectiveDate !== dar.targetEffectiveDate || !sameDarCorrectionValue('additionalDocuments', rows, openedRows)) throw new Error('รายการเอกสารใน DAR เปลี่ยน กรุณารีเฟรชก่อนขึ้นทะเบียน');
    const previousById = await readMasters(tx, rows);
    const previous = previousById[rows[0].key];
    if (currentDar.status === 'REGISTERED' && previous?.darReferenceId === dar.id) return { alreadyRegistered: true, previousFile: null, linked: !!currentDar.linkedPreviousDocuments?.length };
    const now = new Date().toISOString();
    const plan = planDarMasterRegistration(currentDar, previousById, user.userName, now, 'register', links);
    for (const record of plan.records) tx.set(doc(db, 'dcs_documents', record.id), clean(record));
    tx.update(darRef, { status: 'REGISTERED', updatedAt: now });
    return { alreadyRegistered: false, linked: false, previousFile: previous?.currentFileStoragePath ? { docId: previous.id, path: previous.currentFileStoragePath, revision: previous.currentRevision, newRevision: currentDar.proposedRevision || currentDar.currentRevision || '00' } : null };
  });
  const previousFile = registrationResult.previousFile;
  if (previousFile && (previousFile.revision !== previousFile.newRevision || dar.requestType === 'OBSOLETE')) {
    await httpsCallable(firebaseFunctions, 'cancelPreviousRevision')({ docId: previousFile.docId, previousPath: previousFile.path, previousRevision: previousFile.revision, newRevision: previousFile.newRevision });
  }
  if (!registrationResult.alreadyRegistered) await writeAudit(user, 'DOCUMENT_REGISTERED', dar.docNo, dar.proposedRevision, `ขึ้นทะเบียนจาก ${dar.id} เข้า Master List`, { darId: dar.id });
  if (dar.requestType !== 'OBSOLETE') {
    const automatic = await httpsCallable<{ darId: string }, { distributionId?: string; existing?: boolean; skipped?: boolean }>(
      firebaseFunctions,
      'createAutomaticDistributionFromDar',
      { timeout: 540000 },
    )({ darId: dar.id });
    const distributionId = automatic.data.distributionId;
    if (distributionId) {
      await httpsCallable(firebaseFunctions, 'stampControlledCopies', { timeout: 540000 })({ distributionId });
      if (registrationResult.linked) {
        try { await httpsCallable(firebaseFunctions, 'syncDocumentReturnRequests', { timeout: 120000 })({ distributionId }); }
        catch { throw new Error('ขึ้นทะเบียนแล้ว แต่ตรวจรายการคืนเอกสารเดิมไม่สำเร็จ ให้ DCC กด “ตรวจรายการคืนฉบับเดิม” อีกครั้ง'); }
      }
      await writeAudit(user, 'DISTRIBUTION_INITIATED', dar.docNo, dar.proposedRevision, `สร้างและแจกจ่ายอัตโนมัติ ${distributionId} หลังอนุมัติ ${dar.id}`, { darId: dar.id, distributionId, automatic: true, reusedExisting: automatic.data.existing === true });
    }
  }
};

// Only fills absent entries for a registered NEW DAR. It never changes an
// existing document and does not create a DAR or distribution record.
export const recoverDarMasterDocuments = async (user: CurrentUserSession, opened: DarRecord) => {
  if (user.userRole !== 'DCC_ADMIN' || auth.currentUser?.uid !== user.uid) throw new Error('เฉพาะ DCC ที่เข้าสู่ระบบเท่านั้นที่เติมรายการได้');
  const openedRows = getDarMasterRows(opened);
  const darRef = doc(db, 'dcs_dars', opened.id);
  return runTransaction(db, async tx => {
    const darSnap = await tx.get(darRef);
    if (!darSnap.exists()) throw new Error('ไม่พบใบ DAR');
    const dar = { ...darSnap.data(), id: opened.id } as DarRecord;
    const rows = getDarMasterRows(dar);
    if (rows.map(row => row.key).join('|') !== openedRows.map(row => row.key).join('|')) throw new Error('รายการเอกสารเปลี่ยน กรุณารีเฟรช');
    const previousById = await readMasters(tx, rows);
    const now = new Date().toISOString();
    const plan = planDarMasterRegistration(dar, previousById, user.userName, now, 'recover');
    for (const record of plan.records) tx.set(doc(db, 'dcs_documents', record.id), clean(record));
    if (plan.records.length) {
      const auditRef = doc(collection(db, 'dcs_audit_logs'));
      tx.set(auditRef, clean({ id: auditRef.id, timestamp: now, createdAt: now, ...actorFields(user), actionType: 'MASTER_LIST_UPDATED', docNo: dar.docNo, revision: dar.proposedRevision, description: `เติมรายการ Master List ที่ตกหล่นจาก ${dar.id}`, details: { darId: dar.id, createdDocNos: plan.records.map(row => row.docNo), conflicts: plan.conflicts } }));
    }
    return { created: plan.records.map(record => record.docNo), conflicts: plan.conflicts };
  });
};

export const createDistributionRecord = async (user: CurrentUserSession, master: MasterDocument, selectedDepartments: Department[], instructions: string, files?: { name: string; size: string; type: string; dataUrl?: string }[], onProgress?: (message: string, percent: number) => void) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC เท่านั้นที่แจกจ่ายเอกสารได้');
  const darAllocation = (master.distributionDepartments || []).map(item => ({ ...item, dept: canonicalDistributionDepartment(item.dept) }));
  const requiredDepartments = darAllocation.map(item => item.dept);
  const finalDepartments = Array.from(new Set((selectedDepartments || []).map(canonicalDistributionDepartment)));
  if (!finalDepartments.length || finalDepartments.some(dept => !DEPARTMENTS.some(item => item.id === dept && item.id !== 'DCC'))) throw new Error('กรุณาเลือกแผนกที่ต้องการแจกจ่าย');
  const allocation = finalDepartments.map(dept => darAllocation.find(item => item.dept === dept) || ({ dept, copies: 1, position: `ผู้รับผิดชอบเอกสารประจำ ${dept} (DCC เพิ่ม)` }));
  if (files?.some(file => !file.dataUrl)) throw new Error('ข้อมูล PDF ไม่ครบ กรุณาเลือกไฟล์ใหม่');
  if ((files?.length || 0) > 20) throw new Error('อัปโหลดได้สูงสุด 20 ไฟล์ต่อชุดแจกจ่าย');
  if (files?.some(file => file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf'))) throw new Error('ไฟล์ Controlled Copy ทุกไฟล์ต้องเป็น PDF เท่านั้น');
  onProgress?.('กำลังตรวจสอบชุดแจกจ่ายเดิมตาม DAR', 2);
  const previous = await getDocs(query(collection(db, 'dcs_distributions'), where('darReferenceId', '==', master.darReferenceId)));
  const existing = findExistingDistribution(master, previous.docs.map(row => ({ ...row.data(), id: row.id }) as DistributionRecord));
  if (existing) {
    const operationId = crypto.randomUUID();
    const sourceFiles: { path: string; name: string }[] = [];
    const distRef = doc(db, 'dcs_distributions', existing.id);
    let stopProgress: (() => void) | undefined;
    try {
      for (let index = 0; index < (files?.length || 0); index += 1) {
        const file = files![index];
        const path = `dcs/distributions/${existing.id}/source/${operationId}-${String(index + 1).padStart(2, '0')}-${safeName(file.name)}`;
        onProgress?.(`กำลังอัปโหลด PDF ${index + 1}/${files!.length}`, 5 + Math.round(((index + 1) / files!.length) * 25));
        await uploadBytes(ref(storage, path), await dataUrlBlob(file.dataUrl!), { contentType: 'application/pdf' });
        sourceFiles.push({ path, name: file.name });
      }
      onProgress?.('กำลังเปิดสิทธิ์รับเอกสารในชุดเดิม', 35);
      stopProgress = onSnapshot(distRef, snapshot => {
        const progress = (snapshot.data() as DistributionRecord | undefined)?.reissueProgress;
        if (progress?.operationId === operationId && progress.percent > 0) onProgress?.(progress.detail, 35 + Math.round(progress.percent * 0.65));
      });
      await httpsCallable(firebaseFunctions, 'reissueControlledCopies', { timeout: 540000 })({ distributionId: existing.id, operationId, departments: finalDepartments, sourceFiles, instructions });
      onProgress?.('เปิดสิทธิ์รับใหม่ในชุดเดิมสำเร็จ ลายเซ็นครั้งแรกยังคงอยู่', 100);
      await writeAudit(user, 'DISTRIBUTION_INITIATED', master.docNo, master.currentRevision, `เปิดสิทธิ์รับเพิ่มในชุดเดิม ${existing.distributionNo}`, { targets: finalDepartments, distributionId: existing.id }).catch(error => console.warn('REISSUE_AUDIT_FAILED', error));
      return existing.distributionNo;
    } finally {
      stopProgress?.();
      // Keep staged PDFs if the callable timed out: the server may still be processing them.
    }
  }
  if (!files?.length) throw new Error('ต้องแนบ PDF อย่างน้อย 1 ไฟล์สำหรับการแจกจ่ายครั้งแรก');
  onProgress?.('กำลังออกเลขที่ใบแจกจ่าย', 2);
  const seq = await nextNumber('distribution');
  const year = new Date().getFullYear();
  const distributionNo = `DC-DIS-${year}-${String(seq).padStart(4, '0')}`;
  const id = distributionNo;
  const now = new Date();
  const sourceStoragePaths: string[] = [];
  try {
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      onProgress?.(`กำลังอัปโหลดไฟล์ ${index + 1}/${files.length}: ${file.name}`, 5 + Math.round(((index + 1) / files.length) * 30));
      const path = `dcs/distributions/${id}/source/${String(index + 1).padStart(2, '0')}-${safeName(file.name)}`;
      await uploadBytes(ref(storage, path), await dataUrlBlob(file.dataUrl!), { contentType: 'application/pdf' });
      sourceStoragePaths.push(path);
    }
  } catch (error) {
    await Promise.all(sourceStoragePaths.map(path => deleteObject(ref(storage, path)).catch(() => undefined)));
    throw error;
  }
  const targets = allocation.map(item => ({ dept: item.dept, allocatedCopies: item.copies, copyNo: `${item.copies} สำเนา`, isDownloaded: false, downloadTimestamp: null, downloaderName: null, downloaderEmpId: null, downloaderPosition: null, signatureDataUrl: null, status: 'PENDING' as const }));
  const allocationByDepartment = Object.fromEntries(allocation.map(item => [item.dept, item.copies]));
  const departmentExpirationEpoch = Object.fromEntries(targets.map(target => [target.dept, now.getTime() + 3 * DAY_MS]));
  const record: DistributionRecord & { createdAt: string; receipts: Record<string, unknown> } = clean({
    id, distributionNo, docId: master.id, docNo: master.docNo, docNameTh: master.docNameTh,
    docNameEn: master.docNameEn, docType: master.docType, revision: master.currentRevision,
    effectiveDate: master.effectiveDate, distributedBy: user.userName, distributedDate: now.toISOString(),
    expirationDate: new Date(now.getTime() + 3 * DAY_MS).toISOString(), expirationEpoch: now.getTime() + 3 * DAY_MS, departmentExpirationEpoch, status: 'IN_PROGRESS',
    darReferenceId: master.darReferenceId, targetDepartments: targets.map(t => t.dept), allocationByDepartment, targets, receipts: {},
    instructions, fileName: files[0].name, fileSize: files[0].size, fileType: 'application/pdf',
    fileNames: files.map(file => file.name), fileSizes: files.map(file => file.size), fileTypes: files.map(() => 'application/pdf'),
    sourceStoragePath: sourceStoragePaths[0], sourceStoragePaths, storageStatus: 'PROCESSING', stampStatus: 'PROCESSING', processingStage: 'UPLOADED', processingDetail: `อัปโหลดต้นฉบับครบ ${files.length} ไฟล์`, processingPercent: 38, allDownloadedAt: null, fileDeletedAt: null,
    createdAt: now.toISOString(),
  });
  const distributionRef = doc(db, 'dcs_distributions', id);
  await setDoc(distributionRef, { ...record, expirationAt: Timestamp.fromMillis(record.expirationEpoch) });
  onProgress?.('บันทึกรายการแล้ว กำลังเริ่มประทับตรา', 38);
  const stopProgress = onSnapshot(distributionRef, snapshot => {
    const progress = snapshot.data() as DistributionRecord | undefined;
    if (typeof progress?.processingPercent === 'number') {
      onProgress?.(progress.processingDetail || progress.processingStage || 'กำลังประมวลผล', progress.processingPercent);
    }
  });
  try {
    await httpsCallable(firebaseFunctions, 'stampControlledCopies', { timeout: 540000 })({ distributionId: id });
  } catch (error) {
    stopProgress();
    await updateDoc(doc(db, 'dcs_distributions', id), { stampStatus: 'FAILED', storageStatus: 'PURGE_PENDING', updatedAt: new Date().toISOString() });
    throw error;
  }
  stopProgress();
  onProgress?.('ประทับตราและจัดเตรียมไฟล์ครบแล้ว', 100);
  await writeAudit(user, 'DISTRIBUTION_INITIATED', master.docNo, master.currentRevision, `แจกจ่าย ${distributionNo} จำนวน ${files.length} ไฟล์ ตามรายชื่อหน่วยงานใน ${master.darReferenceId}`, { targets: record.targetDepartments, darTargets: requiredDepartments, dccAddedTargets: finalDepartments.filter(dept => !requiredDepartments.includes(dept)), fileCount: files.length });
  return distributionNo;
};

export const manageDistributionRecord = async (user: CurrentUserSession, distribution: DistributionRecord, action: 'CANCEL' | 'DELETE', reason = '') => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC เท่านั้นที่จัดการรายการแจกจ่ายได้');
  if (action === 'DELETE' && Object.keys({ ...(distribution.firstReceipts || {}), ...(distribution.receipts || {}), ...(distribution.returnReceipts || {}) }).length > 0) {
    throw new Error('ลบไม่ได้ เนื่องจากมีหลักฐานรับหรือคืนเอกสารแล้ว กรุณาใช้ปุ่มยกเลิก');
  }
  await httpsCallable<{ distributionId: string; action: 'CANCEL' | 'DELETE'; reason: string }, unknown>(
    firebaseFunctions,
    'manageDistributionRecord',
    { timeout: 120000 },
  )({ distributionId: distribution.id, action, reason });
  await writeAudit(
    user,
    action === 'CANCEL' ? 'DISTRIBUTION_CANCELLED' : 'DISTRIBUTION_DELETED',
    distribution.docNo,
    distribution.revision,
    action === 'CANCEL'
      ? `ยกเลิกรายการแจกจ่าย ${distribution.distributionNo}: ${reason}`
      : `ลบรายการแจกจ่ายทดลอง ${distribution.distributionNo}`,
    { distributionNo: distribution.distributionNo, receiptCount: Object.keys(distribution.receipts || {}).length },
  );
};

export const normalizeQaQcDepartments = async (user: CurrentUserSession, distributionId: string) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC เท่านั้นที่รวมข้อมูล QA/QC ได้');
  const callable = httpsCallable<{ distributionId: string }, { normalized: boolean; targetCount?: number; keptReceipt?: boolean }>(
    firebaseFunctions,
    'normalizeQaQcDepartments',
    { timeout: 540000 },
  );
  const result = await callable({ distributionId });
  return result.data;
};

export const acknowledgeDownload = async (
  user: CurrentUserSession,
  distribution: DistributionRecord,
  dept: Department,
  person: { name: string; empId: string; position: string; signatureDataUrl: string },
  onProgress?: (message: string, percent: number) => void,
) => {
  if (user.currentDept !== dept) throw new Error('บัญชีนี้ไม่ตรงกับหน่วยงานผู้รับเอกสาร');
  const distRef = doc(db, 'dcs_distributions', distribution.id);
  const latest = await getDocFromServer(distRef);
  if (!latest.exists()) throw new Error('ไม่พบรายการแจกจ่าย');
  const fresh = latest.data() as DistributionRecord;
  const access = getDistributionDownloadAccess(fresh, dept);
  if (!access.canDownload) throw new Error(access.message);
  const departmentPaths = fresh.departmentFileLists?.[dept] || (fresh.departmentFiles?.[dept] ? [fresh.departmentFiles[dept]] : []);

  const withTimeout = async <T,>(task: Promise<T>, milliseconds: number, message: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task,
        new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  // Resolve lightweight token URLs instead of downloading every PDF into browser memory.
  // This avoids mobile browsers hanging on the first large file and lets the user
  // download each file directly after the receipt transaction succeeds.
  const downloadUrls: string[] = [];
  for (let index = 0; index < departmentPaths.length; index += 1) {
    onProgress?.(`กำลังตรวจสอบสิทธิ์ไฟล์ ${index + 1}/${departmentPaths.length}`, 5 + Math.round(((index + 1) / departmentPaths.length) * 55));
    downloadUrls.push(await withTimeout(
      getDownloadURL(ref(storage, departmentPaths[index])),
      30000,
      `ขอลิงก์ไฟล์ที่ ${index + 1} ใช้เวลานานเกินไป กรุณาตรวจสอบอินเทอร์เน็ตแล้วลองใหม่`,
    ));
  }

  onProgress?.('กำลังตรวจสอบลายเซ็นที่ลงทะเบียน', 70);
  if (!user.signaturePath) throw new Error('บัญชีนี้ยังไม่มีลายเซ็นที่อนุมัติ กรุณาติดต่อ DCC');
  await withTimeout(getDownloadURL(ref(storage, user.signaturePath)), 30000, 'ไม่สามารถตรวจสอบลายเซ็นที่ลงทะเบียนได้ กรุณาลองใหม่');

  onProgress?.('กำลังบันทึกหลักฐานการรับเอกสาร', 82);
  const transferId = crypto.randomUUID();
  await withTimeout(runTransaction(db, async tx => {
      const snapshot = await tx.get(distRef);
      const current = snapshot.data() as DistributionRecord & { receipts?: Record<string, any> };
      if (!current) throw new Error('ไม่พบรายการแจกจ่าย');
      if (!hasDistributionAllocation(current, dept)) throw new Error('รายการแจกจ่ายนี้ถูกยกเลิกหรือไม่มีสิทธิ์รับเอกสารแล้ว กรุณาติดต่อ DCC');
      if (!current.targetDepartments.includes(dept)) throw new Error('หน่วยงานนี้ไม่อยู่ในรายชื่อแจกจ่าย');
      const currentAccess = getDistributionDownloadAccess(current, dept);
      if (!currentAccess.canDownload) throw new Error(currentAccess.message);
      if (current.receipts?.[dept]?.downloadedAt) throw new Error('หน่วยงานนี้ดาวน์โหลดฉบับนี้ไปแล้ว');
      const receipt = { dept, receivedCopies: current.allocationByDepartment[dept], downloadedAt: new Date().toISOString(), downloaderName: person.name, downloaderEmpId: person.empId, downloaderPosition: person.position, downloaderUid: user.uid, signatureStoragePath: user.signaturePath, transferStatus: 'PENDING' as const, transferId, transferredIndexes: [] };
      const receipts = { ...(current.receipts || {}), [dept]: receipt };
      const allDownloaded = current.targetDepartments.every(targetDept => isReceiptTransferComplete(receipts[targetDept]));
      tx.update(distRef, clean({ receipts, status: allDownloaded ? 'COMPLETED' : 'IN_PROGRESS', allDownloadedAt: allDownloaded ? new Date().toISOString() : null, storageStatus: 'AVAILABLE', updatedAt: new Date().toISOString() }));
    }), 60000, 'บันทึกหลักฐานใช้เวลานานเกินไป กรุณาลองใหม่');
  onProgress?.('บันทึกการรับสำเร็จ กำลังเตรียมดาวน์โหลด', 100);
  await writeAudit(user, 'CONTROLLED_COPY_DOWNLOADED', distribution.docNo, distribution.revision, `หน่วยงาน ${dept} รับและเตรียมดาวน์โหลด Controlled Copy จำนวน ${downloadUrls.length} ไฟล์`, { distributionNo: distribution.distributionNo, fileCount: downloadUrls.length }).catch(error => console.error('RECEIPT_AUDIT_FAILED', error));
  return { downloadUrls, transferId };
};

export const completeControlledTransfer = async (distributionId: string, transferId: string, file: number | 'all', method: 'picker' | 'confirmed') => {
  const complete = httpsCallable<{ distributionId: string; transferId: string; file: number | 'all'; method: 'picker' | 'confirmed' }, { complete: boolean; transferredIndexes: number[] }>(
    firebaseFunctions, 'completeControlledTransfer', { timeout: 60000 },
  );
  return (await complete({ distributionId, transferId, file, method })).data;
};

export const createCopyRequestRecord = async (user: CurrentUserSession, distribution: DistributionRecord, dept: Department, requestedBy: string, empId: string, reasonType: CopyReRequest['reasonType'], reasonDetails: string) => {
  if (user.currentDept !== dept) throw new Error('ไม่มีสิทธิ์ยื่นคำขอแทนหน่วยงานอื่น');
  // Read the version before querying so concurrent submissions using this
  // protocol cannot both commit after observing an empty request list.
  const lockRef = doc(db, 'dcs_counters', `copy-request-lock-${encodeURIComponent(distribution.id)}-${encodeURIComponent(canonicalDistributionDepartment(dept))}`);
  const initialLock = await getDocFromServer(lockRef);
  const initialVersion = initialLock.data()?.value || 0;
  const existing = await getDocsFromServer(query(collection(db, 'dcs_copy_requests'), where('dept', '==', dept)));
  const pending = existing.docs.map(item => item.data() as CopyReRequest).find(item => item.distributionId === distribution.id && ['PENDING', 'PROCESSING'].includes(item.status));
  if (pending) throw new Error(`มีคำขอ ${pending.id} รอ DCC พิจารณาอยู่แล้ว ไม่ต้องส่งคำขอซ้ำ`);
  const now = new Date();
  const year = now.getFullYear();
  const counterRef = doc(db, 'dcs_counters', `request-${year}`);
  const distRef = doc(db, 'dcs_distributions', distribution.id);
  const record = await runTransaction(db, async tx => {
    const [lockSnapshot, counterSnapshot, latest] = await Promise.all([tx.get(lockRef), tx.get(counterRef), tx.get(distRef)]);
    if ((lockSnapshot.data()?.value || 0) !== initialVersion) throw new Error('มีการส่งคำขอพร้อมกัน กรุณาตรวจสอบสถานะคำขอก่อนลองใหม่');
    if (!hasDistributionAllocation(latest.data() as DistributionRecord | undefined, dept)) throw new Error('รายการแจกจ่ายนี้ถูกยกเลิกหรือไม่มีสิทธิ์รับเอกสารแล้ว กรุณาติดต่อ DCC');
    const seq = (counterSnapshot.data()?.value || 0) + 1;
    const id = `REQ-${year}-${String(seq).padStart(4, '0')}`;
    const timestamp = new Date().toISOString();
    const row: CopyReRequest & { createdAt: string } = { id, distributionId: distribution.id, distributionNo: distribution.distributionNo, docNo: distribution.docNo, docNameTh: distribution.docNameTh, revision: distribution.revision, dept, requestedBy, empId, reasonType, reasonDetails, requestDate: timestamp, createdAt: timestamp, status: 'PENDING' };
    tx.set(lockRef, { value: initialVersion + 1, kind: 'copyRequestLock', year: 0, updatedAt: timestamp });
    tx.set(counterRef, { value: seq, kind: 'request', year, updatedAt: timestamp });
    tx.set(doc(db, 'dcs_copy_requests', id), clean(row));
    return row;
  });
  // A failed audit write must not tell the user submission failed after the
  // request was already committed, which would encourage another attempt.
  await writeAudit(user, 'COPY_RE_REQUESTED', record.docNo, record.revision, `ยื่นคำขอไฟล์ใหม่ ${record.id}`, { distributionNo: record.distributionNo, dept }).catch(error => console.error('COPY_REQUEST_AUDIT_FAILED', error));
};

export const decideCopyRequest = async (user: CurrentUserSession, request: CopyReRequest, approve: boolean, note: string, files?: { name: string; size: string; type: string; dataUrl: string }[]) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC เท่านั้นที่พิจารณาคำขอได้');
  let reissuedDistributionId = '';
  if (approve) {
    const requests = await getDocsFromServer(query(collection(db, 'dcs_copy_requests'), where('dept', '==', request.dept)));
    const conflict = findConflictingCopyRequest(request, requests.docs.map(item => item.data() as CopyReRequest));
    if (conflict) throw new Error(`คำขอ ${conflict.id} ได้รับการพิจารณาหรือกำลังดำเนินการแล้ว กรุณาตรวจสอบและไม่อนุมัติคำขอซ้ำ`);
    const requestRef = doc(db, 'dcs_copy_requests', request.id);
    await runTransaction(db, async transaction => {
      const current = await transaction.get(requestRef);
      if (!current.exists()) throw new Error('ไม่พบคำขอออกไฟล์ใหม่');
      const status = current.data().status;
      if (status === 'PROCESSING') throw new Error('คำขอนี้กำลังดำเนินการอยู่ กรุณารอ ห้ามกดอนุมัติซ้ำ');
      if (status !== 'PENDING') throw new Error('คำขอนี้ถูกดำเนินการไปแล้ว กรุณารีเฟรชหน้าจอ');
      transaction.update(requestRef, clean({
        status: 'PROCESSING',
        processingByUid: user.uid,
        processingByName: user.userName,
        processingStartedAt: new Date().toISOString(),
        processingError: null,
        updatedAt: new Date().toISOString(),
      }));
    });

    try {
      reissuedDistributionId = request.distributionId;
      await updateDoc(requestRef, clean({
        pendingDecisionNote: note,
        reissuedDistributionId: request.distributionId,
        processingDetail: 'กำลังเปิดสิทธิ์รับเอกสารอีก 3 วันในใบแจกจ่ายเดิม',
        processingPercent: 25,
        updatedAt: new Date().toISOString(),
      }));
      await httpsCallable(firebaseFunctions, 'reissueControlledCopies', { timeout: 540000 })({ distributionId: request.distributionId, requestId: request.id });
    } catch (error) {
      // A timeout may arrive after the server committed APPROVED. Never roll that back.
      // Confirmed rejections can be retried; an uncertain timeout stays in progress.
      const retryableRejection = ['functions/aborted', 'functions/failed-precondition', 'functions/invalid-argument', 'functions/not-found'].includes(String((error as { code?: string })?.code));
      await runTransaction(db, async transaction => {
        const current = await transaction.get(requestRef);
        if (!current.exists() || current.data().status !== 'PROCESSING') return;
        transaction.update(requestRef, clean({
          status: retryableRejection ? 'PENDING' : 'PROCESSING',
          reissuedDistributionId: request.distributionId,
          processingError: error instanceof Error ? error.message : String(error),
          updatedAt: new Date().toISOString(),
        }));
      }).catch(() => undefined);
      throw error;
    }
  }
  if (!approve) await runTransaction(db, async tx => {
    const requestRef = doc(db, 'dcs_copy_requests', request.id);
    const current = await tx.get(requestRef);
    if (!current.exists() || current.data().status !== 'PENDING') throw new Error('คำขอนี้ถูกดำเนินการไปแล้ว กรุณารีเฟรชหน้าจอ');
    tx.update(requestRef, clean({ status: 'REJECTED', dccDecisionBy: user.userName, dccDecisionDate: new Date().toISOString(), dccDecisionNote: note, reissuedDistributionId, updatedAt: new Date().toISOString() }));
  });
  await writeAudit(user, 'RE_REQUEST_APPROVED', request.docNo, request.revision, `${approve ? 'อนุมัติ' : 'ปฏิเสธ'}คำขอ ${request.id}`, { note });
};

export const getStorageFileUrl = async (path: string) => getDownloadURL(ref(storage, path));

export const downloadStorageFileBlob = async (path: string): Promise<Blob> => {
  const snapshot = await import('firebase/storage').then(({ getBlob }) => getBlob(ref(storage, path)));
  return snapshot;
};

const CONTROLLED_DOWNLOAD_ENDPOINT = 'https://asia-southeast1-dar-online-form.cloudfunctions.net/downloadControlledCopyFile';

export const downloadControlledCopyFromServer = async (
  distributionId: string,
  fileIndex: number | 'all',
  signal?: AbortSignal,
): Promise<Blob> => {
  if (!auth.currentUser) throw new Error('กรุณาเข้าสู่ระบบใหม่');
  const token = await auth.currentUser.getIdToken();
  const query = new URLSearchParams({ distributionId });
  if (fileIndex === 'all') query.set('all', '1');
  else query.set('index', String(fileIndex));
  const response = await fetch(`${CONTROLLED_DOWNLOAD_ENDPOINT}?${query.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
    signal,
  });
  if (!response.ok) {
    const code = await response.json().then(value => value?.error).catch(() => 'DOWNLOAD_FAILED');
    const messages: Record<string, string> = {
      DOWNLOAD_EXPIRED: 'สิทธิ์ดาวน์โหลดของแผนกหมดอายุแล้ว กรุณาร้องขอ DCC',
      FILE_NOT_AVAILABLE: 'ไฟล์ถูกยกเลิกหรือลบแล้ว กรุณาติดต่อ DCC',
      FILE_NOT_FOUND: 'ไม่พบไฟล์ Controlled Copy กรุณาร้องขอ DCC เตรียมไฟล์ใหม่',
      FILES_NOT_FOUND: 'ไม่พบไฟล์ Controlled Copy กรุณาร้องขอ DCC เตรียมไฟล์ใหม่',
      DISTRIBUTION_NOT_FOUND: 'ไม่พบรายการแจกจ่าย กรุณาติดต่อ DCC',
      NOT_A_RECIPIENT: 'ไม่มีสิทธิ์รับเอกสารในรายการนี้ กรุณาติดต่อ DCC',
      RECEIPT_REQUIRED: 'ไม่พบหลักฐานการรับเอกสารของบัญชีนี้',
    };
    throw Object.assign(new Error(messages[code] || 'เซิร์ฟเวอร์ไม่สามารถส่งไฟล์ได้ กรุณาลองใหม่'), { code });
  }
  return response.blob();
};

export const saveDistributionSheetRecord = async (
  user: CurrentUserSession,
  distribution: DistributionRecord,
  sheetDocNo: string,
  sheetDocNameTh: string,
  receiveRevision: string,
  returnRevision: string,
  rows: Array<{ id: string; dept?: string; position: string; copies: string; returnDate: string; returnSignerName?: string; returnSignature?: string; returnSignatureStoragePath?: string }>,
) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC เท่านั้นที่บันทึกใบแจกจ่าย-เรียกคืนได้');
  if (!sheetDocNo.trim() || !sheetDocNameTh.trim()) throw new Error('กรุณาระบุรหัสเอกสารและชื่อเอกสารบนใบแจกจ่ายให้ครบ');
  if (!rows.length || rows.some(row => !row.position.trim() || !Number.isInteger(Number(row.copies)) || Number(row.copies) < 1)) throw new Error('กรุณาระบุตำแหน่งผู้ถือครองและจำนวนสำเนาเป็นจำนวนเต็มอย่างน้อย 1');
  if (rows.some(row => Boolean(row.returnDate) !== Boolean(row.returnSignature || row.returnSignatureStoragePath))) throw new Error('ข้อมูลเรียกคืนต้องมีลายเซ็นและวันที่คืนให้ครบทั้งสองรายการ');
  const storedRows = await Promise.all(rows.map(async row => {
    let returnSignatureStoragePath = row.returnSignatureStoragePath || distribution.distributionSheet?.rows.find(item => item.dept === row.dept && item.position === row.position)?.returnSignatureStoragePath;
    if (row.returnSignature?.startsWith('data:')) {
      returnSignatureStoragePath = `dcs/distribution-sheet-signatures/${user.uid}/${distribution.id}/${safeName(row.id)}.png`;
      await uploadBytes(ref(storage, returnSignatureStoragePath), await dataUrlBlob(row.returnSignature), { contentType: 'image/png' });
    }
    return clean({ dept: row.dept, position: row.position, copies: row.copies, returnDate: row.returnDate || '', returnSignerName: row.returnSignerName || '', returnSignatureStoragePath: returnSignatureStoragePath || '' });
  }));
  const retainedPaths = new Set(storedRows.map(row => row.returnSignatureStoragePath).filter(Boolean));
  const removedPaths = (distribution.distributionSheet?.rows || []).map(row => row.returnSignatureStoragePath).filter((path): path is string => Boolean(path) && !retainedPaths.has(path));
  await Promise.all(removedPaths.map(path => deleteObject(ref(storage, path)).catch(() => undefined)));
  const updatedAt = new Date().toISOString();
  await updateDoc(doc(db, 'dcs_distributions', distribution.id), clean({ distributionSheet: { docNo: sheetDocNo.trim(), docNameTh: sheetDocNameTh.trim(), receiveRevision, returnRevision, rows: storedRows, updatedAt, updatedBy: user.userName }, updatedAt }));
  await writeAudit(user, 'SIGNATURE_CAPTURED', distribution.docNo, distribution.revision, `บันทึกใบแจกจ่าย-เรียกคืน ${distribution.distributionNo}`, { distributionNo: distribution.distributionNo });
};

export const saveMasterDocument = async (user: CurrentUserSession, input: Omit<MasterDocument, 'id' | 'createdAt' | 'updatedAt' | 'revisionHistory'>) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC เท่านั้นที่แก้ไข Master List ได้');
  const id = documentKey(input.docNo);
  const now = new Date().toISOString();
  const record: MasterDocument = clean({ ...input, id, createdAt: now, updatedAt: now, revisionHistory: [{ rev: input.currentRevision, effectiveDate: input.effectiveDate, darNo: input.darReferenceId, reason: 'ขึ้นทะเบียนโดย DCC', registeredBy: user.userName, registeredDate: now.slice(0, 10), status: 'ACTIVE', controlledDriveLink: input.controlledDriveLink || '' }] });
  await runTransaction(db, async tx => {
    if (await readMasterByKey(id, tx)) throw new Error(`รหัส ${input.docNo} มีใน Master List แล้ว`);
    tx.set(doc(db, 'dcs_documents', id), record);
  });
  await writeAudit(user, 'DOCUMENT_REGISTERED', record.docNo, record.currentRevision, 'ขึ้นทะเบียนเอกสารโดย DCC');
};

export const reviseMasterDocument = async (user: CurrentUserSession, master: MasterDocument, newRev: string, effectiveDate: string, darNo: string, reason: string, driveLink: string) => {
  if (user.userRole !== 'DCC_ADMIN') throw new Error('เฉพาะ DCC เท่านั้นที่แก้ไข Master List ได้');
  const history = [...master.revisionHistory.map(item => ({ ...item, status: 'SUPERSEDED' as const })), { rev: newRev, effectiveDate, darNo, reason, registeredBy: user.userName, registeredDate: new Date().toISOString().slice(0, 10), status: 'ACTIVE' as const, controlledDriveLink: driveLink }];
  await updateDoc(doc(db, 'dcs_documents', master.id), clean({ currentRevision: newRev, effectiveDate, controlledDriveLink: driveLink, revisionHistory: history, updatedAt: new Date().toISOString() }));
  if (master.currentFileStoragePath && master.currentRevision !== newRev) {
    await httpsCallable(firebaseFunctions, 'cancelPreviousRevision')({ docId: master.id, previousPath: master.currentFileStoragePath, previousRevision: master.currentRevision, newRevision: newRev });
  }
};



export const downloadDarAttachmentFromServer = async (darId: string, index: number, group: 'new' | 'previous' = 'new', mode: 'download' | 'preview' | 'save' = 'download', transferId?: string): Promise<Blob> => {
  if (!auth.currentUser) throw new Error('กรุณาเข้าสู่ระบบใหม่');
  const token = await auth.currentUser.getIdToken();
  const query = new URLSearchParams({ darId, index: String(index), group, mode });
  const response = await fetch(`https://asia-southeast1-dar-online-form.cloudfunctions.net/downloadDarAttachmentFile?${query}`, {
    headers: { Authorization: `Bearer ${token}`, ...(transferId ? { 'X-DCS-Transfer': transferId } : {}) }, cache: 'no-store',
  });
  if (!response.ok) {
    const { error, message } = await response.json().catch(() => ({ error: 'DOWNLOAD_FAILED' }));
    if (error === 'TRANSFER_ERROR' && message) throw new Error(message);
    if (error === 'ALREADY_SAVED') throw new Error('DCC ดาวน์โหลดต้นฉบับนี้แล้ว');
    if (error === 'SAVE_REQUIRED') throw new Error('กรุณารีเฟรชหน้าเพื่อบันทึกต้นฉบับลงเครื่อง');
    const messages: Record<string, string> = { FORBIDDEN: 'ไม่มีสิทธิ์เปิดไฟล์แนบของ DAR นี้', FILE_NOT_FOUND: 'ไม่พบไฟล์แนบในระบบ กรุณาติดต่อ DCC', DAR_NOT_FOUND: 'ไม่พบใบ DAR นี้', INACTIVE_USER: 'บัญชีไม่มีสิทธิ์ใช้งาน กรุณาติดต่อ DCC' };
    throw new Error(messages[error] || 'ดาวน์โหลดไฟล์แนบ DAR ไม่สำเร็จ กรุณาลองใหม่');
  }
  if (mode === 'save' && (!transferId || response.headers.get('X-DCS-Transfer') !== transferId)) {
    throw new Error('เซิร์ฟเวอร์ยังไม่รองรับการบันทึกต้นฉบับแบบครั้งเดียว');
  }
  return response.blob();
};

type DarReceipt = { darId: string; index: number; transferId: string; digest?: string; cancel?: boolean };
const finishDarOriginal = (data: DarReceipt) => httpsCallable<DarReceipt, { status: 'DELETED' | 'PURGE_PENDING' | 'CANCELLED' }>(
  firebaseFunctions, 'finishDarOriginal',
)(data);

const receiptKey = (uid: string, darId: string, index: number) => `dcs:original:${uid}:${darId}:${index}`;
async function confirmOriginal(key: string, receipt: DarReceipt) {
  const forget = () => {
    try {
      const stored = JSON.parse(localStorage.getItem(key) || 'null');
      if (stored?.transferId === receipt.transferId) localStorage.removeItem(key);
    } catch { /* storage may be disabled */ }
  };
  try {
    const result = await finishDarOriginal(receipt);
    forget();
    return result.data.status;
  } catch (error) {
    // The reservation may have been replaced after a long disconnection.
    if (['functions/permission-denied', 'functions/data-loss', 'functions/invalid-argument'].includes((error as { code?: string }).code || '')) forget();
    throw error;
  }
}

// Retry only the receipt, never a second file transfer, after a network loss.
export async function retryDarReceipts(uid: string) {
  let keys: string[];
  try { keys = Object.keys(localStorage).filter(key => key.startsWith(`dcs:original:${uid}:`)); }
  catch { return; }
  for (const key of keys) {
    if (auth.currentUser?.uid !== uid) return;
    try {
      const receipt = JSON.parse(localStorage.getItem(key) || 'null') as DarReceipt;
      if (receipt?.digest && !receipt.cancel) await confirmOriginal(key, receipt);
    } catch { /* connection may still be offline */ }
  }
}

export function saveDarOriginal(darId: string, index: number, name: string) {
  return saveOneOriginal(darId, index, name);
}

// Both entry points use the same reservation and verified receipt protocol.
async function saveOneOriginal(darId: string, index: number, name: string, folder?: FileSystemDirectoryHandle) {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('กรุณาเข้าสู่ระบบใหม่');
  const key = receiptKey(uid, darId, index);
  let pending: string | null = null;
  try { pending = localStorage.getItem(key); } catch { /* private browsing */ }
  if (pending) return confirmOriginal(key, JSON.parse(pending));
  const fileName = originalFileName(darId, index, name);
  let handle: FileSystemFileHandle | null = null;
  if (!folder) {
    if (!window.confirm(`บันทึก ${name} ลงเครื่องได้ครั้งเดียว\nหลังตรวจสอบไฟล์แล้ว ระบบจะลบไฟล์แนบนี้ออกจาก DAR ทันที กรุณาเลือกที่เก็บที่ปลอดภัย`)) return;
    handle = await pickOriginal(fileName);
    if (!handle) return;
  }
  const transfer = { darId, index, transferId: crypto.randomUUID() };
  let digest: string;
  try {
    const blob = await downloadDarAttachmentFromServer(darId, index, 'new', 'save', transfer.transferId);
    if (auth.currentUser?.uid !== uid) throw new Error('บัญชีผู้ใช้เปลี่ยนไป กรุณาเข้าสู่ระบบใหม่');
    const target = folder ? await folder.getFileHandle(fileName, { create: true }) : handle!;
    digest = await writeAndVerify(target, blob);
  } catch (error) {
    await finishDarOriginal({ ...transfer, cancel: true }).catch(() => undefined);
    throw error;
  }
  const receipt = { ...transfer, digest };
  try { localStorage.setItem(key, JSON.stringify(receipt)); } catch { /* still confirm immediately */ }
  try { return await confirmOriginal(key, receipt); }
  catch {
    throw new Error('บันทึกลงเครื่องแล้ว แต่ยังยืนยันกับเซิร์ฟเวอร์ไม่ได้ โปรดเก็บไฟล์ไว้และเปิดหน้า DAR อีกครั้งเมื่อเชื่อมต่อได้');
  }
}

export type DarBatchProgress = {
  total: number;
  saved: number;
  pendingCleanup: number;
  failed: { index: number; name: string; message: string }[];
};

export async function saveAllDarOriginals(dar: DarRecord, onProgress: (progress: DarBatchProgress) => void) {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('กรุณาเข้าสู่ระบบใหม่');
  const queue = getDarAttachments(dar)
    .map((file, index) => ({ index, name: file.name }))
    .filter(({ index }) => !dar.originalDownloads?.[index]);
  if (!queue.length) return;
  // Open the directory picker while the user's click is still active.
  const folder = await pickOriginalDirectory();
  if (!folder || !window.confirm(
    `บันทึกต้นฉบับ ${dar.id} จำนวน ${queue.length} ไฟล์ ลงในโฟลเดอร์ “${folder.name}”\nระบบจะลบไฟล์แนบออกจาก DAR ทีละไฟล์ทันทีที่ตรวจสอบสำเนาในเครื่องผ่าน ยืนยันบันทึกทั้งชุดหรือไม่?`,
  )) return;

  const result: DarBatchProgress = { total: queue.length, saved: 0, pendingCleanup: 0, failed: [] };
  const report = () => onProgress({ ...result, failed: [...result.failed] });
  report();
  async function worker() {
    while (queue.length) {
      const { index, name } = queue.shift()!;
      try {
        if (auth.currentUser?.uid !== uid) throw new Error('บัญชีผู้ใช้เปลี่ยนไป กรุณาเข้าสู่ระบบใหม่');
        const status = await saveOneOriginal(dar.id, index, name, folder!);
        if (status !== 'DELETED' && status !== 'PURGE_PENDING') throw new Error('ยังไม่ได้ยืนยันการบันทึก');
        result.saved++;
        if (status === 'PURGE_PENDING') result.pendingCleanup++;
      } catch (error) {
        result.failed.push({ index, name, message: error instanceof Error ? error.message : 'บันทึกไฟล์ไม่สำเร็จ' });
      }
      report();
    }
  }
  // Bound memory when a DAR has 20 PDFs of up to 25 MB each.
  await Promise.all(Array.from({ length: Math.min(3, result.total) }, worker));
  return result;
}

export const subscribeDocumentReturns = (user: CurrentUserSession, callback: (rows: DocumentReturnRequest[], fromCache: boolean) => void, onError: (error: Error) => void) => {
  const constraints = user.userRole === 'DCC_ADMIN' ? [] : [where('dept', '==', canonicalDistributionDepartment(user.currentDept))];
  return onSnapshot(query(collection(db, 'dcs_document_returns'), ...constraints), { includeMetadataChanges: true }, snap =>
    callback(snap.docs.map(item => ({ ...item.data(), id: item.id } as DocumentReturnRequest)).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))), Boolean(snap.metadata.fromCache || snap.metadata.hasPendingWrites)), onError);
};
export const confirmDocumentReturn = async (returnId: string) => {
  await httpsCallable(firebaseFunctions, 'confirmDocumentReturn', { timeout: 120000 })({ returnId, consent: true });
};

export const syncDocumentReturnRequests = async (distributionId: string) => {
  await httpsCallable(firebaseFunctions, 'syncDocumentReturnRequests', { timeout: 120000 })({ distributionId });
};

