import React, { useRef, useState } from 'react';
import { CheckCircle2, Download, Loader2, AlertCircle } from 'lucide-react';
import type { DarRecord } from '../types';
import type { darOriginalState } from '../utils/darOriginal';
import { saveAllDarOriginals, type DarBatchProgress } from '../services/dcsRepository';

type Props = {
  dar: DarRecord;
  state: ReturnType<typeof darOriginalState>;
  busy: boolean;
  compact?: boolean;
};

export function DarBatchDownload({ dar, state, busy, compact }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const running = useRef(false);
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState<DarBatchProgress | null>(null);
  const label = !state.remaining ? 'ดาวน์โหลดครบแล้ว'
    : state.remaining < state.total ? 'ดาวน์โหลดที่เหลือ' : 'ดาวน์โหลดทั้งหมด';

  async function start() {
    if (running.current || busy || state.disabled) return;
    running.current = true;
    setSaving(true);
    setProgress(null);
    try {
      await saveAllDarOriginals(dar, next => {
        setProgress(next);
        if (dialog.current && !dialog.current.open) dialog.current.showModal();
      });
    } catch (error) {
      alert(error instanceof Error ? error.message : 'เริ่มดาวน์โหลดทั้งชุดไม่ได้');
    } finally {
      running.current = false;
      setSaving(false);
    }
  }

  const finished = progress ? progress.saved + progress.failed.length : 0;
  return <>
    <button type="button" onClick={start} aria-label={`${label} ${dar.id}`}
      disabled={busy || saving || state.disabled}
      title={state.disabled ? state.label : `${label} ${state.remaining} ไฟล์ เลือกโฟลเดอร์ครั้งเดียว`}
      className={`inline-flex items-center justify-center gap-1.5 rounded-lg border border-indigo-700 bg-indigo-700 font-semibold text-white hover:enabled:bg-indigo-800 disabled:cursor-not-allowed disabled:opacity-50 ${compact ? 'px-2 text-[13px]' : 'px-3 py-2 text-sm'}`}>
      {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
      {label}{!compact && !!state.remaining && ` (${state.remaining} ไฟล์)`}
    </button>
    <dialog ref={dialog} onCancel={event => { if (running.current) event.preventDefault(); }}
      aria-label="สถานะดาวน์โหลดต้นฉบับ DAR"
      className="m-auto max-h-[85vh] w-[min(92vw,30rem)] overflow-y-auto whitespace-normal rounded-2xl bg-white p-6 text-left text-sm text-slate-800 shadow-2xl backdrop:bg-slate-950/60">
      {progress && <>
        <div className="flex items-center gap-2">
          {saving ? <Loader2 className="h-5 w-5 animate-spin text-indigo-700" />
            : progress.failed.length ? <AlertCircle className="h-5 w-5 text-amber-700" />
            : <CheckCircle2 className="h-5 w-5 text-emerald-700" />}
          <h3 className="text-lg font-bold">{saving ? 'กำลังบันทึกต้นฉบับ' : progress.failed.length ? 'ยังบันทึกไม่ครบ' : 'บันทึกครบแล้ว'}</h3>
        </div>
        <p role="status" className="mt-3 font-semibold">{dar.id} · ยืนยันแล้ว {progress.saved}/{progress.total} ไฟล์</p>
        <progress aria-label="จำนวนไฟล์ที่ดำเนินการแล้ว" className="my-3 block h-2 w-full accent-indigo-600" value={finished} max={progress.total} />
        {saving && <p>กรุณาเปิดหน้านี้ไว้จนกว่าจะเสร็จ</p>}
        {!!progress.pendingCleanup && <p className="text-amber-800">รอลบไฟล์ออนไลน์ {progress.pendingCleanup} ไฟล์ ระบบจะลองลบอีกครั้งอัตโนมัติ</p>}
        {!!progress.failed.length && <div className="mt-3 rounded-lg bg-amber-50 p-3 text-amber-950">
          <p className="font-semibold">ตรวจสอบไฟล์ต่อไปนี้ แล้วลองดาวน์โหลดอีกครั้ง ระบบจะข้ามไฟล์ที่ยืนยันแล้ว</p>
          <ul className="mt-2 space-y-2">{progress.failed.map(item => <li key={item.index} className="break-words">
            <strong>{item.index + 1}. {item.name}</strong> — {item.message}
          </li>)}</ul>
        </div>}
        {!saving && <button type="button" onClick={() => dialog.current?.close()} className="mt-5 w-full rounded-lg bg-slate-900 px-4 py-2 font-semibold text-white">ปิด</button>}
      </>}
    </dialog>
  </>;
}
