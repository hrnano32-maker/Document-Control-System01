import type { DarRecord, DistributionRecord } from '../types';
import { getDarAttachments } from './darAttachments';

export function darOriginalState(dar: DarRecord, distributions: DistributionRecord[], isDcc: boolean, index?: number) {
  const files = getDarAttachments(dar);
  const receipts = files.map((_, i) => dar.originalDownloads?.[i]);
  const saved = receipts.filter(Boolean).length;
  const receipt = index === undefined ? undefined : receipts[index];
  const unavailable = index === undefined ? saved === files.length : !files[index] || !!receipt;
  const ready = !isDcc || dar.status === 'CANCELLED' ||
    (dar.status === 'REGISTERED' && (dar.requestType === 'OBSOLETE' ||
      distributions.some(d => d.darReferenceId === dar.id && d.stampStatus === 'COMPLETED')));
  const pending = index === undefined ? receipts.some(r => r && !r.deletedAt) : receipt && !receipt.deletedAt;
  const label = !files.length ? 'ไม่มีไฟล์แนบ'
    : unavailable ? (pending ? 'ดาวน์โหลดแล้ว · รอลบออนไลน์' : 'ดาวน์โหลดแล้ว · ลบออนไลน์แล้ว')
    : !ready ? (dar.status === 'REGISTERED' ? 'เปิดดูได้ · รอเตรียมชุดแจกจ่าย' : 'เปิดดูได้ · ยังไม่ขึ้นทะเบียน')
    : index === undefined && saved ? `ดาวน์โหลดแล้ว ${saved}/${files.length}${pending ? ' · รอลบออนไลน์' : ''}`
    : 'ยังไม่ได้ดาวน์โหลด';
  return { disabled: unavailable || !ready, unavailable, label, receipt, total: files.length, remaining: files.length - saved };
}

export function originalFileName(darId: string, index: number, name: string) {
  const clean = (text: string) => text.replace(/[\u0000-\u001f\\/:*?"<>|]/g, '_');
  const stem = clean(name).replace(/\.pdf$/i, '').trim() || 'document';
  // Keep the original index even when a subsequent retry skips earlier files.
  return `${clean(darId)}-${String(index + 1).padStart(2, '0')}-${Array.from(stem).slice(0, 140).join('')}.pdf`;
}

export async function pickOriginalDirectory(): Promise<FileSystemDirectoryHandle | null> {
  const browser = window as Window & {
    showDirectoryPicker?: (options: { id: string; mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
  };
  if (!browser.showDirectoryPicker || !crypto.subtle) {
    throw new Error('กรุณาเปิดด้วย Chrome หรือ Edge บนคอมพิวเตอร์เพื่อเลือกโฟลเดอร์บันทึกทั้งชุด');
  }
  try {
    return await browser.showDirectoryPicker({ id: 'dcc-dar', mode: 'readwrite' });
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') return null;
    throw new Error('เลือกโฟลเดอร์ไม่ได้ กรุณาเลือกโฟลเดอร์ที่อนุญาตให้บันทึกไฟล์ได้');
  }
}

type SavePicker = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileSystemFileHandle>;

export async function pickOriginal(name: string) {
  const browser = window as Window & { showSaveFilePicker?: SavePicker };
  if (!browser.showSaveFilePicker || !crypto.subtle) {
    throw new Error('กรุณาใช้ Chrome หรือ Edge บนคอมพิวเตอร์ผ่าน HTTPS เพื่อยืนยันการบันทึกไฟล์ ระบบยังไม่ลบต้นฉบับ');
  }
  try {
    return await browser.showSaveFilePicker({
      suggestedName: name.replace(/[\\/:*?"<>|]/g, '_'),
      types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }],
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return null;
    throw error;
  }
}

async function digest(blob: Blob) {
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

// Clicking an <a download> or finishing an HTTP response cannot confirm a
// local save. Read the newly closed file back before acknowledging delivery.
export async function writeAndVerify(handle: FileSystemFileHandle, blob: Blob) {
  if (!blob.size || await blob.slice(0, 5).text() !== '%PDF-') throw new Error('ได้รับไฟล์ PDF ไม่สมบูรณ์');
  const expected = await digest(blob);
  const existing = await handle.getFile();
  if (existing.size > 0) {
    if (existing.size === blob.size && await digest(existing) === expected) return expected;
    throw new Error('มีไฟล์อื่นใช้ชื่อนี้อยู่แล้ว กรุณาเลือกชื่อใหม่เพื่อเก็บต้นฉบับทั้งสองไฟล์');
  }
  const writer = await handle.createWritable();
  try {
    await writer.write(blob);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => undefined);
    throw error;
  }
  const saved = await handle.getFile();
  const actual = await digest(saved);
  if (saved.size !== blob.size || actual !== expected) throw new Error('ตรวจสอบไฟล์ในเครื่องไม่ผ่าน ระบบยังไม่ลบต้นฉบับออนไลน์');
  return actual;
}
