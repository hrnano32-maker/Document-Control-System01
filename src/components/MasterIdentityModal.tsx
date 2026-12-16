import React, { useState } from 'react';
import type { CurrentUserSession, MasterDocument } from '../types';
import { correctMasterIdentity } from '../services/documentIdentity';

export function MasterIdentityModal({ master, user, onClose, onSaved }: {
  master: MasterDocument; user: CurrentUserSession; onClose: () => void; onSaved: (code: string) => void;
}) {
  const [values, setValues] = useState({ docNo: master.docNo, docNameTh: master.docNameTh, docNameEn: master.docNameEn || '' });
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setError(''); setSaving(true);
    try {
      await correctMasterIdentity(user, master, values, reason);
      onSaved(values.docNo === master.docNo ? master.docNo : values.docNo.trim().toUpperCase());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'บันทึกไม่สำเร็จ');
      setSaving(false);
    }
  };
  return <div role="dialog" aria-modal="true" aria-labelledby="identity-title"
    className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/70 p-4"
    onKeyDown={e => { if (e.key === 'Escape' && !saving) onClose(); }}>
    <form onSubmit={submit} className="max-h-[90vh] w-full max-w-lg space-y-4 overflow-auto rounded-2xl bg-white p-5 text-sm text-slate-800 shadow-xl">
      <h3 id="identity-title" className="text-lg font-bold">แก้ไขรหัสและชื่อเอกสาร</h3>
      <p className="rounded-lg bg-indigo-50 p-3 text-indigo-900">
        <strong>{master.docNo} · Rev.{master.currentRevision} · {master.ownerDept}</strong><br />
        ระบบจะอัปเดต Master List และใบ DAR ฉบับปัจจุบันที่เชื่อมกัน โดยคงไฟล์ PDF และประวัติ Revision เดิมไว้
      </p>
      <fieldset disabled={saving} className="space-y-3">
        {([['docNo', 'รหัสเอกสาร'], ['docNameTh', 'ชื่อเอกสารภาษาไทย'], ['docNameEn', 'ชื่อเอกสารภาษาอังกฤษ (ถ้ามี)']] as const)
          .map(([key, label]) => <label key={key} className="block font-semibold">{label}
            <input className="mt-1 w-full rounded-lg border p-2 font-normal" autoFocus={key === 'docNo'}
              required={key !== 'docNameEn'} maxLength={key === 'docNo' ? 160 : 500} value={values[key]}
              onChange={e => setValues({ ...values, [key]: e.target.value })} />
          </label>)}
        <label className="block font-semibold">เหตุผลที่ DCC แก้ไข (บังคับกรอก)
          <textarea required maxLength={1000} rows={2} className="mt-1 w-full rounded-lg border p-2 font-normal"
            value={reason} onChange={e => setReason(e.target.value)} />
        </label>
      </fieldset>
      {error && <p role="alert" className="text-red-700">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" disabled={saving} onClick={onClose} className="rounded-lg border px-4 py-2">ยกเลิก</button>
        <button type="submit" disabled={saving || !reason.trim()} className="rounded-lg bg-indigo-600 px-4 py-2 font-bold text-white disabled:opacity-50">
          {saving ? 'กำลังบันทึก…' : 'บันทึกการแก้ไข'}
        </button>
      </div>
    </form>
  </div>;
}
