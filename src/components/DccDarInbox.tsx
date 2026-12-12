import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BellRing, ChevronRight, X } from 'lucide-react';
import { useDcs } from '../context/DcsContext';
import { darRequestLabel, darReviewQueue, newSubmissions } from '../utils/darInbox';
import { notifyBackgroundDar } from '../services/pwaService';

export const DccDarInbox: React.FC = () => {
  const { dars, darSync, openDarReview, retryDarSync } = useDcs();
  const [open, setOpen] = useState(false);
  const [arrivals, setArrivals] = useState<string[]>([]);
  const previous = useRef<Set<string> | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const queue = useMemo(() => darReviewQueue(dars), [dars]);
  const fresh = queue.filter(row => row.status === 'PENDING_REVIEW' && arrivals.includes(row.id));
  const ready = darSync === 'ready';
  const failed = darSync === 'error';

  useEffect(() => {
    if (failed) { setOpen(true); return; }
    // Wait for the server, not the cache or an uncommitted local write.
    if (!ready) return;
    const added = newSubmissions(queue, previous.current);
    const initial = previous.current === null;
    previous.current = new Set(queue.map(row => row.id));
    if (!queue.length) { setOpen(false); setArrivals([]); return; }
    if (initial || added.length) {
      setArrivals(added.map(row => row.id));
      setOpen(true);
      if (added.length) void notifyBackgroundDar(added[0].id, added.length);
    }
  }, [queue, ready, failed]);

  useEffect(() => {
    if (!ready || !queue.length) return;
    const title = document.title;
    document.title = `(${queue.length}) DAR รอตรวจ • ${title}`;
    return () => { document.title = title; };
  }, [ready, queue.length]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!panel.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  useEffect(() => {
    const visit = (id: string | null) => {
      if (!ready || !id || !queue.some(row => row.id === id)
          || document.querySelector('#dar-create-modal-backdrop, #dar-review-modal-backdrop, [aria-modal="true"], main .fixed.inset-0')) {
        setOpen(true);
        return;
      }
      setOpen(false);
      openDarReview(id);
    };
    const params = new URLSearchParams(window.location.search);
    if (ready && params.get('view') === 'dar') {
      const id = params.get('darId');
      params.delete('view');
      params.delete('darId');
      const query = params.toString();
      window.history.replaceState(window.history.state, '', window.location.pathname + (query ? '?' + query : '') + window.location.hash);
      visit(id);
    }
    const onClick = (event: Event) => visit((event as CustomEvent<string>).detail);
    window.addEventListener('dcs:open-dar', onClick);
    return () => window.removeEventListener('dcs:open-dar', onClick);
  }, [queue, ready, openDarReview]);

  const title = failed ? 'เชื่อมต่อรายการ DAR ไม่สำเร็จ' : !ready ? 'กำลังตรวจสอบคำขอ DAR…'
    : fresh.length ? `มีคำขอ DAR ใหม่ ${fresh.length} ใบ` : `คำขอ DAR รอดำเนินการ ${queue.length} ใบ`;
  return (
    <div ref={panel} className="relative shrink-0 print:hidden">
      <button type="button" onClick={() => setOpen(value => !value)} aria-label={title}
        aria-expanded={open} aria-controls="dcc-dar-inbox" title="แจ้งเตือนคำขอ DAR"
        className="relative flex h-10 w-10 cursor-pointer items-center justify-center rounded-xl border border-slate-600 bg-slate-800 hover:bg-slate-700">
        {queue.length || failed ? <BellRing className="h-5 w-5 text-amber-300"/> : <Bell className="h-5 w-5"/>}
        {(failed || queue.length > 0) && <span className="absolute -right-1.5 -top-1.5 min-w-5 rounded-full bg-rose-600 px-1 text-center text-xs font-bold leading-5 text-white">{failed ? '!' : queue.length}</span>}
      </button>
      <div aria-live="polite" aria-atomic="true" className="sr-only">{title}</div>
      {open && <section id="dcc-dar-inbox" aria-label="คำขอรอ DCC ตรวจ"
        className="absolute -right-16 top-full z-50 mt-3 w-[min(24rem,calc(100vw-1.5rem))] overflow-hidden rounded-2xl border border-slate-200 bg-white text-slate-900 shadow-xl sm:-right-20">
        <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-amber-50 px-4 py-3">
          <h2 className="text-base font-bold">{title}</h2>
          <button type="button" aria-label="ปิดแจ้งเตือน DAR" onClick={() => setOpen(false)} className="rounded-lg p-1.5 hover:bg-amber-100"><X className="h-5 w-5"/></button>
        </div>
        {failed ? <div role="alert" className="p-4 text-sm">ยังตรวจสอบคำขอใหม่ไม่ได้
          <button type="button" onClick={retryDarSync} className="ml-3 font-bold text-indigo-700 underline">ลองเชื่อมต่ออีกครั้ง</button>
        </div> : !ready ? <p className="p-4 text-sm">กำลังรอข้อมูลล่าสุดจากระบบ</p>
          : !queue.length ? <p className="p-4 text-sm">ไม่มีคำขอ DAR รอตรวจ</p>
          : <div className="max-h-[55vh] divide-y divide-slate-100 overflow-y-auto">
            {queue.map(dar => <button type="button" key={dar.id} aria-label={`เปิดตรวจ ${dar.id} จาก ${dar.requestDept}`}
              onClick={() => { setOpen(false); openDarReview(dar.id); }}
              className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm hover:bg-indigo-50">
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center justify-between gap-1">
                  <strong className="font-mono text-indigo-800">{dar.id}</strong>
                  <span className="text-xs font-semibold text-amber-800">{dar.status === 'UNDER_REVIEW' ? 'กำลังตรวจ' : arrivals.includes(dar.id) ? 'ใหม่ · รอตรวจ' : 'รอตรวจ'}</span>
                </span>
                <span className="mt-1 block font-semibold">{dar.requestDept} · {darRequestLabel(dar)}</span>
                <span className="block truncate text-slate-600">{dar.docNo} · {dar.docNameTh}</span>
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-slate-400"/>
            </button>)}
          </div>}
      </section>}
    </div>
  );
};
