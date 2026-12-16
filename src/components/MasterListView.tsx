import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useDcs } from '../context/DcsContext';
import { MasterDocument, DOCUMENT_TYPES, DEPARTMENTS, DocumentType } from '../types';
import { MasterListPrintModal } from './MasterListPrintModal';
import { MasterRevisionDatesModal } from './MasterRevisionDatesModal';
import { MasterIdentityModal } from './MasterIdentityModal';
import { restoreMasterRevisionDates } from '../services/masterDateRepository';
import { findExistingDistribution, initialDistributionSelection, canonicalDistributionDepartment, resolveDistributionAnchor, isDistributedMasterForDepartment } from '../utils/distributionReopen';
import { getMasterRevisionHistory, hasMissingRevisionDates } from '../utils/masterRevisions';
import { validateDarPdf } from '../utils/darAttachments';
import { getDarMasterRows, masterDocumentKey } from '../utils/darMasterRegistration';
import { recoverDarMasterDocuments } from '../services/dcsRepository';
import {
  FileText,
  PenLine,
  Search,
  Filter,
  History,
  Send,
  Stamp,
  ExternalLink,
  Download,
  Printer,
  Sparkles,
  CheckCircle2,
  AlertCircle,
  FolderOpen,
  Calendar,
  X,
  Layers,
  ArrowRight,
  ShieldCheck,
  FileSpreadsheet,
  Clock,
  Eye,
} from 'lucide-react';

export const MasterListView: React.FC = () => {
  const {
    masterListDocuments,
    dars,
    distributions,
    currentUser,
    setActiveView,
    openStamperForDoc,
    createDistribution,
    openDocumentViewer,
  } = useDcs();

  const [searchQuery, setSearchQuery] = useState('');
  const [selectedType, setSelectedType] = useState<string>('ALL');
  const [selectedDept, setSelectedDept] = useState<string>('ALL');
  const [selectedStatus, setSelectedStatus] = useState<string>('ALL');
  const [historyDocument, setSelectedDocForHistory] = useState<MasterDocument | null>(null);
  const [quickDistributeDoc, setQuickDistributeDoc] = useState<MasterDocument | null>(null);
  const [isPrintModalOpen, setIsPrintModalOpen] = useState(false);
  const [targetDepts, setTargetDepts] = useState<string[]>([]);
  const [distInstructions, setDistInstructions] = useState('');
  const [distSuccessMsg, setDistSuccessMsg] = useState('');
  const [distError, setDistError] = useState('');
  const [distFiles, setDistFiles] = useState<{ name: string; size: string; type: string; dataUrl: string }[]>([]);
  const [isDistributing, setIsDistributing] = useState(false);
  const [isCheckingPdf, setIsCheckingPdf] = useState(false);
  const [invalidPdf, setInvalidPdf] = useState(false);
  const [distProgressText, setDistProgressText] = useState('');
  const [distProgressPercent, setDistProgressPercent] = useState(0);

  const [editingDates, setEditingDates] = useState<MasterDocument | null>(null);
  const [editingIdentity, setEditingIdentity] = useState<MasterDocument | null>(null);
  const [dateMessage, setDateMessage] = useState('');
  const [restoringDates, setRestoringDates] = useState(false);
  const [restoreError, setRestoreError] = useState('');
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const attemptedRestores = useRef(new Set<string>());
  const attemptedDarRecovery = useRef(new Set<string>());
  const [recoveryMessage, setRecoveryMessage] = useState('');
  const [recoveryError, setRecoveryError] = useState('');
  const revisionSources = useMemo(() => {
    const byId = new Map(masterListDocuments.map(master => [master.id, master]));
    const byDar = new Map(dars.map(dar => [dar.id, dar]));
    return masterListDocuments.map(master => {
      const dar = byDar.get(master.darReferenceId);
      const previous = master.previousDocumentId ? byId.get(master.previousDocumentId) : undefined;
      return { master, dar, previous };
    });
  }, [masterListDocuments, dars]);
  const revisionDocuments = useMemo(() => revisionSources.map(({ master, dar, previous }) => ({
    ...master, revisionHistory: getMasterRevisionHistory(master, dar, previous),
  })), [revisionSources]);
  const selectedDocForHistory = historyDocument
    ? revisionDocuments.find(master => master.id === historyDocument.id) || historyDocument : null;

  // Registered NEW DARs from before multi-row registration may lack rows 2–6.
  // Only DCC repairs them, with each absent record rechecked in a transaction.
  useEffect(() => {
    if (currentUser.userRole !== 'DCC_ADMIN') return;
    const known = new Map<string, MasterDocument>(masterListDocuments.map(master => [masterDocumentKey(master.docNo), master]));
    const candidates = dars.filter(dar => {
      if (dar.status !== 'REGISTERED' || dar.requestType !== 'NEW' || !dar.additionalDocuments?.length || attemptedDarRecovery.current.has(dar.id)) return false;
      try {
        const rows = getDarMasterRows(dar);
        const primary = known.get(rows[0].key);
        return primary?.darReferenceId === dar.id && primary.status === 'ACTIVE' && rows.slice(1).some(row => !known.has(row.key));
      } catch { return false; }
    });
    if (!candidates.length) return;
    let stopped = false;
    void (async () => {
      for (const dar of candidates) {
        if (stopped) break;
        attemptedDarRecovery.current.add(dar.id);
        try {
          const result = await recoverDarMasterDocuments(currentUser, dar);
          if (!stopped && result.created.length) setRecoveryMessage(`เติม Master List จาก ${dar.id} แล้ว: ${result.created.join(', ')}`);
          if (!stopped && result.conflicts.length) setRecoveryError(`${dar.id}: รหัส ${result.conflicts.join(', ')} มีทะเบียนอื่นอยู่แล้ว กรุณาตรวจสอบ ไม่ได้เขียนทับ`);
        } catch (error) {
          if (!stopped) setRecoveryError(`${dar.id}: ${error instanceof Error ? error.message : 'เติมรายการไม่สำเร็จ'}`);
        }
      }
    })();
    return () => { stopped = true; };
  }, [currentUser.uid, currentUser.userRole, dars, masterListDocuments]);

  useEffect(() => {
    if (currentUser.userRole !== 'DCC_ADMIN') return;
    const candidates = revisionSources.filter(({ master, dar, previous }) => hasMissingRevisionDates(master, dar, previous))
      .map(({ master, dar, previous }) => ({
        master,
        key: JSON.stringify([master.id, master.updatedAt, getMasterRevisionHistory(master, dar, previous).map(row => [row.rev, row.effectiveDate])]),
      })).filter(({ key }) => !attemptedRestores.current.has(key));
    if (!candidates.length) { setRestoringDates(false); return; }
    let stopped = false;
    setRestoringDates(true);
    void (async () => {
      for (const { master, key } of candidates) {
        if (stopped) break;
        try {
          await restoreMasterRevisionDates(currentUser, master.id);
          attemptedRestores.current.add(key);
        }
        catch (error) {
          if (!stopped) {
            attemptedRestores.current.add(key);
            setRestoreError(`${master.docNo}: ${error instanceof Error ? error.message : 'เติมประวัติวันที่ไม่สำเร็จ'}`);
          }
        }
      }
      if (!stopped) setRestoringDates(false);
    })();
    return () => { stopped = true; };
  }, [revisionSources, currentUser.uid, currentUser.userRole, restoreAttempt]);

  // Close modals on Escape key press
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (selectedDocForHistory) setSelectedDocForHistory(null);
        if (quickDistributeDoc) setQuickDistributeDoc(null);
        if (isPrintModalOpen) setIsPrintModalOpen(false);
      }
    };
    if (selectedDocForHistory || quickDistributeDoc || isPrintModalOpen) {
      window.addEventListener('keydown', handleKeyDown);
    }
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedDocForHistory, quickDistributeDoc, isPrintModalOpen]);

  // Automatic departmental Master List: documents owned by this department
  // plus every document actively distributed to this department.
  const accessibleDocuments = revisionDocuments.filter(doc => {
    if (currentUser.userRole === 'DCC_ADMIN') return true;
    if (doc.ownerDept === currentUser.currentDept) return true;
    return isDistributedMasterForDepartment(doc, distributions, currentUser.currentDept);
  });

  // Filter documents
  const filteredDocs = accessibleDocuments.filter(doc => {
    const matchSearch =
      doc.docNo.toLowerCase().includes(searchQuery.toLowerCase()) ||
      doc.docNameTh.toLowerCase().includes(searchQuery.toLowerCase()) ||
      doc.docNameEn.toLowerCase().includes(searchQuery.toLowerCase()) ||
      doc.darReferenceId.toLowerCase().includes(searchQuery.toLowerCase());

    const matchType = selectedType === 'ALL' || doc.docType === selectedType;
    const matchDept = selectedDept === 'ALL' || doc.ownerDept === selectedDept;
    const matchStatus = selectedStatus === 'ALL' || doc.status === selectedStatus;

    return matchSearch && matchType && matchDept && matchStatus;
  });

  const existingDistribution = quickDistributeDoc ? findExistingDistribution(quickDistributeDoc, distributions) : undefined;

  const handleOpenQuickDistribute = (doc: MasterDocument) => {
    const anchor = resolveDistributionAnchor(doc, masterListDocuments);
    if (!anchor) { window.alert('ไม่พบเอกสารหลักของชุด DAR นี้ กรุณาตรวจสอบก่อนแจกจ่าย'); return; }
    setQuickDistributeDoc(anchor);
    setTargetDepts(initialDistributionSelection(anchor, findExistingDistribution(anchor, distributions)));
    setDistFiles([]);
    setInvalidPdf(false);
    setDistInstructions(`แจกจ่ายเอกสารควบคุม ${anchor.docNo} Rev.${anchor.currentRevision} กรุณาดาวน์โหลดภายใน 3 วัน`);
    setDistSuccessMsg('');
    setDistError('');
    setDistProgressText('');
    setDistProgressPercent(0);
    setIsDistributing(false);
  };

  const handleConfirmDistribution = async () => {
    if (!quickDistributeDoc || targetDepts.length === 0 || (!existingDistribution && distFiles.length === 0)) return;
    setDistError(''); setIsDistributing(true);
    setDistProgressText('กำลังตรวจสอบข้อมูลก่อนแจกจ่าย');
    setDistProgressPercent(1);
    try {
      const distNo = await createDistribution(
        quickDistributeDoc.id,
        targetDepts as any,
        distInstructions,
        distFiles,
        (message, percent) => {
          setDistProgressText(message);
          setDistProgressPercent(Math.max(0, Math.min(100, percent)));
        },
      );
      setDistProgressText('ดำเนินการครบทุกขั้นตอน');
      setDistProgressPercent(100);
      setDistSuccessMsg(existingDistribution ? `เปิดรับเพิ่มในชุดเดิม ${distNo} สำเร็จ` : `สร้างชุดแจกจ่าย ${distNo} สำเร็จ`);
    } catch (error) {
      setDistError(error instanceof Error ? error.message : 'สร้างรายการแจกจ่ายไม่สำเร็จ');
      setIsDistributing(false); return;
    }
    setTimeout(() => {
      setQuickDistributeDoc(null);
      setDistSuccessMsg('');
      setActiveView('distribution');
    }, 1200);
  };

  const handlePrintMasterList = () => {
    setIsPrintModalOpen(true);
  };

  const handleExportCSV = () => {
    const headers = [
      'Document No',
      'Document Name TH',
      'Document Name EN',
      'Type',
      'Owner Dept',
      'Current Rev',
      'Effective Date',
      'Review Due Date',
      'Status',
      'DAR Ref',
    ];

    const rows = filteredDocs.map(d => [
      `"${d.docNo}"`,
      `"${d.docNameTh.replace(/"/g, '""')}"`,
      `"${d.docNameEn.replace(/"/g, '""')}"`,
      `"${d.docType}"`,
      `"${d.ownerDept}"`,
      `"Rev.${d.currentRevision}"`,
      `"${d.effectiveDate}"`,
      `"${d.reviewDueDate}"`,
      `"${d.status}"`,
      `"${d.darReferenceId}"`,
    ]);

    const csvContent = 'data:text/csv;charset=utf-8,\uFEFF' + [headers.join(','), ...rows.map(e => e.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `DCC_Master_List_${new Date().toISOString().split('T')[0]}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div id="dcs-masterlist-view" className="space-y-6 pb-12">
      
      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white p-5 rounded-2xl border border-slate-200 shadow-xs">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-bold text-slate-900 tracking-tight">
              ทะเบียนเอกสารควบคุม (Master List)
            </h1>
            <span className="bg-indigo-100 text-indigo-800 text-xs font-bold px-2.5 py-0.5 rounded-full border border-indigo-200">
              {filteredDocs.length} ฉบับ
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            ระบบอัปเดต Master List และประวัติ Revision อัตโนมัติเมื่อขึ้นทะเบียนผ่าน DAR (ไม่ต้องคีย์ซ้ำ)
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={handleExportCSV}
            className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl transition-colors flex items-center gap-1.5 cursor-pointer shadow-xs"
          >
            <Download className="w-4 h-4" />
            ส่งออก CSV
          </button>
          <button
            onClick={handlePrintMasterList}
            className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl transition-colors flex items-center gap-1.5 cursor-pointer shadow-xs"
          >
            <Printer className="w-4 h-4" />
            พิมพ์ Master List
          </button>
          {currentUser.currentDept === 'DCC' && (
            <button
              onClick={() => setActiveView('dar')}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl transition-all shadow-sm flex items-center gap-1.5 cursor-pointer"
            >
              <Sparkles className="w-4 h-4" />
              ขึ้นทะเบียนผ่าน DAR
            </button>
          )}
        </div>
      </div>

      {recoveryMessage && <div role="status" className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900">{recoveryMessage}</div>}
      {recoveryError && <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">{recoveryError}</div>}

      {/* Search and Filters Strip */}
      <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200 shadow-xs space-y-3.5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-2 border-b border-slate-100 pb-2.5">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-800">
            <Filter className="w-4 h-4 text-indigo-600" />
            <span>ตัวกรองข้อมูล Master List (เลือกเพื่อค้นหาหรือพิมพ์รายงาน)</span>
          </div>
          <div className="flex items-center gap-2.5">
            <span className="text-xs text-slate-600">
              พบ <strong className="text-indigo-700 font-bold">{filteredDocs.length}</strong> รายการ
            </span>
            <button
              type="button"
              id="btn-print-masterlist-filter"
              onClick={handlePrintMasterList}
              className="px-3.5 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-bold rounded-xl border border-indigo-200 transition-colors flex items-center gap-1.5 cursor-pointer shadow-2xs"
              title="พิมพ์ Master List ตามตัวกรองปัจจุบัน"
            >
              <Printer className="w-4 h-4" />
              พิมพ์ Master List ({filteredDocs.length})
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-3.5">
          
          {/* Search Bar */}
          <div className="md:col-span-1">
            <label className="block text-xs font-bold text-slate-600 mb-1">ค้นหาเอกสาร:</label>
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                placeholder="ค้นหาชื่อเอกสาร, รหัส หรือ DAR..."
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                className="w-full pl-9 pr-3.5 py-2.5 text-sm border border-slate-300 rounded-xl focus:ring-2 focus:ring-indigo-500 focus:outline-none bg-slate-50/50"
              />
            </div>
          </div>

          {/* Type Filter */}
          <div>
            <label className="block text-xs font-bold text-slate-600 mb-1">ประเภทเอกสาร:</label>
            <select
              value={selectedType}
              onChange={e => setSelectedType(e.target.value)}
              className="w-full px-3.5 py-2.5 text-xs sm:text-sm font-medium border border-slate-300 rounded-xl focus:ring-2 focus:ring-indigo-500 focus:outline-none bg-white"
            >
              <option value="ALL">📁 ทุกประเภทเอกสาร (All Types)</option>
              {DOCUMENT_TYPES.map(t => (
                <option key={t.code} value={t.code}>
                  {t.code} - {t.labelTh}
                </option>
              ))}
            </select>
          </div>

          {/* Department Filter */}
          <div>
            <label className="block text-xs font-bold text-slate-600 mb-1">หน่วยงานเจ้าของ:</label>
            <select
              value={selectedDept}
              onChange={e => setSelectedDept(e.target.value)}
              className="w-full px-3.5 py-2.5 text-xs sm:text-sm font-medium border border-slate-300 rounded-xl focus:ring-2 focus:ring-indigo-500 focus:outline-none bg-white"
            >
              <option value="ALL">🏢 ทุกหน่วยงานเจ้าของ (All Depts)</option>
              {DEPARTMENTS.map(d => (
                <option key={d.id} value={d.id}>
                  {d.id} - {d.nameTh}
                </option>
              ))}
            </select>
          </div>

          {/* Status Filter */}
          <div>
            <label className="block text-xs font-bold text-slate-600 mb-1">สถานะเอกสาร:</label>
            <select
              value={selectedStatus}
              onChange={e => setSelectedStatus(e.target.value)}
              className="w-full px-3.5 py-2.5 text-xs sm:text-sm font-medium border border-slate-300 rounded-xl focus:ring-2 focus:ring-indigo-500 focus:outline-none bg-white"
            >
              <option value="ALL">🟢 ทุกสถานะ (Active & Obsolete)</option>
              <option value="ACTIVE">🟢 ใช้งานอยู่ (Active)</option>
              <option value="OBSOLETE">🔴 ยกเลิกแล้ว (Obsolete)</option>
              <option value="UNDER_REVISION">🟡 อยู่ระหว่างทบทวน</option>
            </select>
          </div>

        </div>
      </div>

      {restoringDates && <p role="status" className="mb-3 rounded-lg bg-indigo-50 p-3 text-sm text-indigo-800">กำลังเติมวันที่ Revision จากใบ DAR...</p>}
      {dateMessage && <p role="status" className="mb-3 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">{dateMessage}</p>}
      {restoreError && currentUser.userRole === 'DCC_ADMIN' && <div role="alert" className="mb-3 rounded-lg bg-red-50 p-3 text-sm text-red-700">
        เติมวันที่ใน Master List ไม่สำเร็จ: {restoreError}
        <button type="button" className="ml-3 font-bold underline" onClick={() => { attemptedRestores.current.clear(); setRestoreError(''); setRestoreAttempt(value => value + 1); }}>ลองอีกครั้ง</button>
      </div>}
      {/* Master List Table */}
      <style>{`
        @media (max-width: 1023px) {
          #dcs-masterlist-view .master-list-table,
          #dcs-masterlist-view .master-list-table tbody { display: block; }
          #dcs-masterlist-view .master-list-table colgroup,
          #dcs-masterlist-view .master-list-table thead { display: none; }
          #dcs-masterlist-view .master-list-table tbody tr { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px 12px; padding: 12px; }
          #dcs-masterlist-view .master-list-table tbody td { display: block; min-width: 0; padding: 4px; border: 0; text-align: left; white-space: normal; overflow-wrap: anywhere; }
          #dcs-masterlist-view .master-list-table tbody td::before { content: attr(data-label); display: block; margin-bottom: 3px; color: #64748b; font-size: 12px; font-weight: 600; }
          #dcs-masterlist-view .master-list-table tbody td.master-list-actions { grid-column: 1 / -1; }
          #dcs-masterlist-view .master-list-table tbody td.master-list-actions > div { justify-content: flex-start; }
          #dcs-masterlist-view .master-list-table tbody td.master-list-actions button { display: inline-flex; align-items: center; gap: 4px; padding: 6px 8px; font-size: 13px; }
        }
      `}</style>
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="w-full">
          <table className="master-list-table w-full table-fixed text-sm text-left border-collapse">
            <colgroup><col style={{width:'13%'}}/><col style={{width:'21%'}}/><col style={{width:'6%'}}/><col style={{width:'9%'}}/><col style={{width:'8%'}}/><col style={{width:'9%'}}/><col style={{width:'9%'}}/><col style={{width:'8%'}}/><col style={{width:'17%'}}/></colgroup>
            <thead>
              <tr className="bg-slate-900 text-white font-bold uppercase text-[13px] tracking-normal">
                <th className="py-3 px-2 border-r border-slate-800">รหัสเอกสาร (Doc No.)</th>
                <th className="py-3 px-2 border-r border-slate-800">ชื่อเอกสาร (Document Name)</th>
                <th className="py-3 px-2 border-r border-slate-800 text-center">ประเภท</th>
                <th className="py-3 px-2 border-r border-slate-800 text-center">หน่วยงาน</th>
                <th className="py-3 px-2 border-r border-slate-800 text-center">Rev. ปัจจุบัน</th>
                <th className="py-3 px-2 border-r border-slate-800 text-center">วันที่มีผลบังคับใช้</th>
                <th className="py-3 px-2 border-r border-slate-800 text-center">ครบกำหนดทบทวน</th>
                <th className="py-3 px-2 border-r border-slate-800 text-center">สถานะ</th>
                <th className="py-3 px-2 text-center">การจัดการ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {filteredDocs.length === 0 ? (
                <tr>
                  <td colSpan={9} className="p-10 text-center text-slate-400 text-base [grid-column:1/-1]">
                    <FolderOpen className="w-10 h-10 mx-auto mb-2 text-slate-300" />
                    ไม่พบเอกสารตามเงื่อนไขที่ระบุ
                  </td>
                </tr>
              ) : (
                filteredDocs.map(doc => {
                  const typeObj = DOCUMENT_TYPES.find(t => t.code === doc.docType);
                  return (
                    <tr key={doc.id} className="hover:bg-slate-50/80 transition-colors">
                      
                      {/* Doc No */}
                      <td data-label="รหัสเอกสาร" className="py-3 px-2 border-r border-slate-100 font-mono font-bold text-indigo-900 text-sm break-all align-top">
                        <div className="flex items-start gap-1.5">
                          <FileText className="w-4.5 h-4.5 text-indigo-600 shrink-0" />
                          <span className="text-sm font-extrabold min-w-0 break-all">{doc.docNo}</span>
                        </div>
                        {doc.previousDocNo && <div className="mt-1 text-xs font-normal text-slate-600">รหัสเดิม: {doc.previousDocNo}</div>}
                        {doc.supersededByDocNo && <div className="mt-1 text-xs font-normal text-slate-600">เปลี่ยนเป็น: {doc.supersededByDocNo}</div>}
                      </td>

                      {/* Doc Name */}
                      <td data-label="ชื่อเอกสาร" className="py-3 px-2 border-r border-slate-100 align-top break-words [overflow-wrap:anywhere]">
                        <div className="space-y-1">
                          <div className="font-bold text-slate-900 text-sm leading-snug">{doc.docNameTh}</div>
                          <div className="text-[13px] text-slate-500 italic">{doc.docNameEn}</div>
                          <div className="text-xs text-slate-400 font-mono font-medium">
                            DAR Ref: {doc.darReferenceId}
                          </div>
                          {doc.distributionSetDocId && <div className="text-xs text-indigo-700">ไฟล์และใบแจกจ่ายอยู่ในชุด DAR เดียวกัน</div>}
                        </div>
                      </td>

                      {/* Type Badge */}
                      <td data-label="ประเภท" className="py-3 px-1 border-r border-slate-100 text-center align-top">
                        <span className={`inline-block max-w-full break-all leading-tight px-1.5 py-1 rounded-full text-xs font-bold border ${typeObj?.badgeColor || 'bg-slate-100 text-slate-700'}`}>
                          {doc.docType}
                        </span>
                      </td>

                      {/* Owner Dept */}
                      <td data-label="หน่วยงาน" className="py-3 px-1 border-r border-slate-100 text-center font-bold text-slate-800 text-sm align-top break-words [overflow-wrap:anywhere]">
                        {doc.ownerDept}
                      </td>

                      {/* Current Rev */}
                      <td data-label="Rev. ปัจจุบัน" className="py-3 px-1 border-r border-slate-100 text-center align-top">
                        <button
                          onClick={() => setSelectedDocForHistory(doc)}
                          className="inline-flex max-w-full items-center gap-1 font-mono font-bold text-[13px] px-1 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 cursor-pointer transition-colors"
                          title="คลิกเพื่อดูประวัติ Revision ทั้งหมด"
                        >
                          <span className="min-w-0 break-all">Rev.{doc.currentRevision}</span>
                          <History className="w-4 h-4 shrink-0" />
                        </button>
                      </td>

                      {/* Effective Date */}
                      <td data-label="วันที่มีผลบังคับใช้" className="py-3 px-1 border-r border-slate-100 text-center text-slate-800 tabular-nums text-[13px] font-semibold align-top break-words">
                        {doc.effectiveDate}
                      </td>

                      {/* Review Due Date */}
                      <td data-label="ครบกำหนดทบทวน" className="py-3 px-1 border-r border-slate-100 text-center text-slate-600 tabular-nums text-[13px] font-medium align-top break-words">
                        {doc.reviewDueDate}
                      </td>

                      {/* Status */}
                      <td data-label="สถานะ" className="py-3 px-1 border-r border-slate-100 text-center align-top">
                        {doc.status === 'ACTIVE' ? (
                          <span className="inline-flex items-center gap-1 font-bold text-xs px-1.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                            <CheckCircle2 className="w-4 h-4" /> Active
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 font-bold text-xs px-1.5 py-1 rounded-full bg-rose-100 text-rose-800 border border-rose-300">
                            <AlertCircle className="w-4 h-4" /> Obsolete
                          </span>
                        )}
                      </td>

                      {/* Actions */}
                      <td data-label="การจัดการ" className="master-list-actions p-1.5 text-center align-top">
                        <div className="flex flex-wrap items-center justify-center gap-1">
                          
                          {/* History */}
                          <button
                            onClick={() => setSelectedDocForHistory(doc)}
                            aria-label={`ดูประวัติ Revision ${doc.docNo}`}
                            className="p-1.5 text-slate-600 hover:text-indigo-600 hover:bg-slate-100 rounded-xl transition-colors cursor-pointer"
                            title="ดูประวัติ Revision ทั้งหมด"
                          >
                            <History className="w-4.5 h-4.5" /><span className="sr-only max-lg:not-sr-only">ประวัติ</span>
                          </button>

                          {currentUser.userRole === 'DCC_ADMIN' && <button type="button" onClick={() => { setDateMessage(''); setEditingIdentity(doc); }} aria-label={`แก้ไขรหัสและชื่อเอกสาร ${doc.docNo}`} title="แก้ไขรหัสและชื่อเอกสาร" className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 p-1.5 text-sm text-indigo-700">
                            <PenLine className="h-4 w-4" /><span className="sr-only max-lg:not-sr-only">แก้รหัส/ชื่อ</span>
                          </button>}
                          {currentUser.userRole === 'DCC_ADMIN' && <button type="button" onClick={() => { setDateMessage(''); setEditingDates(doc); }} aria-label={`แก้ไขวันที่ ${doc.docNo}`} className="inline-flex items-center rounded-lg border border-indigo-200 bg-indigo-50 p-1.5 text-indigo-700" title="แก้ไขวันที่แต่ละ Revision และวันครบกำหนดทบทวน">
                            <Calendar className="h-4 w-4" /><span className="sr-only max-lg:not-sr-only">แก้ไขวันที่</span>
                          </button>}

                          {/* Stamper */}
                          <button
                            onClick={() => openStamperForDoc(doc.docNo, doc.docNameTh, doc.currentRevision, doc.ownerDept)}
                            aria-label={`ประทับตรา Controlled Copy ${doc.docNo}`}
                            className="p-1.5 text-slate-600 hover:text-red-600 hover:bg-slate-100 rounded-xl transition-colors cursor-pointer"
                            title="ประทับตรา Controlled Copy"
                          >
                            <Stamp className="w-4.5 h-4.5" /><span className="sr-only max-lg:not-sr-only">ประทับตรา</span>
                          </button>

                          {/* View Document */}
                          <button
                            type="button"
                            onClick={() => openDocumentViewer({
                              title: doc.docNameTh,
                              docNo: doc.docNo,
                              docNameTh: doc.docNameTh,
                              docNameEn: doc.docNameEn,
                              docType: doc.docType,
                              revision: doc.currentRevision,
                              dept: doc.ownerDept,
                              fileName: doc.fileName || `${doc.docNo}_Rev${doc.currentRevision}_CONTROLLED.pdf`,
                              fileSize: doc.fileSize,
                              fileType: doc.fileType,
                              fileDataUrl: doc.fileDataUrl,
                              docId: doc.id,
                              effectiveDate: doc.effectiveDate,
                              isControlledCopy: true,
                            })}
                            className="p-1.5 text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-lg transition-colors cursor-pointer"
                            aria-label={`ดูเอกสาร ${doc.docNo}`}
                            title="เปิดดูตัวอย่างเอกสาร & ดาวน์โหลดไฟล์"
                          >
                            <Eye className="w-4.5 h-4.5 text-indigo-600" />
                            <span className="sr-only max-lg:not-sr-only">ดูเอกสาร</span>
                          </button>

                          {/* DCC Distribute Button */}
                          {currentUser.currentDept === 'DCC' && (
                            <>
                              <button
                                type="button"
                                onClick={() => doc.currentFileStoragePath && openDocumentViewer({ title: `${doc.docNameTh} — ไฟล์ต้นฉบับ`, docNo: doc.docNo, docNameTh: doc.docNameTh, docNameEn: doc.docNameEn, docType: doc.docType, revision: doc.currentRevision, dept: doc.ownerDept, fileName: doc.fileName || `${doc.docNo}_Rev${doc.currentRevision}_ORIGINAL.pdf`, fileSize: doc.fileSize, fileType: 'application/pdf', fileStoragePath: doc.currentFileStoragePath, docId: doc.id, effectiveDate: doc.effectiveDate, isControlledCopy: false })}
                                disabled={!doc.currentFileStoragePath}
                                className="p-1.5 bg-white hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 text-slate-800 border border-slate-300 rounded-lg cursor-pointer transition-colors"
                                aria-label={`ไฟล์ต้นฉบับ ${doc.docNo}`}
                                title={doc.currentFileStoragePath ? 'เปิดและดาวน์โหลดไฟล์ PDF ต้นฉบับที่ไม่ประทับตรา' : doc.distributionSetDocId ? 'ไฟล์อยู่ในชุด DAR กรุณาตรวจสอบจากรายการเอกสารหลัก' : 'ไฟล์ต้นฉบับยังอยู่ระหว่างจัดเตรียม'}
                              >
                                <Download className="w-4 h-4" />
                                <span className="sr-only max-lg:not-sr-only">ไฟล์ต้นฉบับ</span>
                              </button>
                              <button
                                onClick={() => handleOpenQuickDistribute(doc)}
                                className="p-1.5 bg-cyan-600 hover:bg-cyan-700 text-white rounded-lg cursor-pointer transition-colors"
                                aria-label={`แจกจ่าย ${doc.docNo}`}
                                title="เพิ่มแผนกหรือแจกจ่ายด้วยตนเอง"
                              >
                                <Send className="w-4 h-4" />
                                <span className="sr-only max-lg:not-sr-only">แจกจ่าย</span>
                              </button>
                            </>
                          )}

                        </div>
                      </td>

                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Revision History Modal */}
      {selectedDocForHistory && (
        <div
          id="revision-history-modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedDocForHistory(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/75 backdrop-blur-xs overflow-y-auto"
        >
          <div className="bg-white rounded-2xl max-w-3xl w-full shadow-2xl border border-slate-200 overflow-hidden animate-in fade-in zoom-in-95 duration-150 my-6">
            
            {/* Modal Header */}
            <div className="bg-slate-900 text-white p-5 flex items-start justify-between border-b border-slate-800">
              <div className="space-y-1">
                <div className="flex items-center gap-2.5">
                  <div className="w-9 h-9 rounded-xl bg-indigo-600/30 border border-indigo-500/30 flex items-center justify-center">
                    <History className="w-5 h-5 text-indigo-300" />
                  </div>
                  <div>
                    <h3 className="font-bold text-base text-white">
                      ประวัติการแก้ไขและ Revision ย้อนหลัง (Document Revision Trail)
                    </h3>
                    <p className="text-[11px] text-slate-300">
                      {selectedDocForHistory.docNo} • {selectedDocForHistory.docNameTh} ({selectedDocForHistory.ownerDept})
                    </p>
                  </div>
                </div>
              </div>
              <button
                type="button"
                id="btn-close-doc-history-header"
                onClick={() => setSelectedDocForHistory(null)}
                aria-label="ปิดหน้าต่าง"
                className="text-slate-400 hover:text-white p-1.5 rounded-xl hover:bg-slate-800 transition-colors cursor-pointer flex items-center gap-1 text-xs"
                title="ปิดหน้าต่าง (Esc)"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 sm:p-6 space-y-5 max-h-[75vh] overflow-y-auto text-xs text-slate-800">
              
              {currentUser.userRole === 'DCC_ADMIN' && <button type="button" onClick={() => setEditingDates(selectedDocForHistory)} className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white"><Calendar className="h-4 w-4" />แก้ไขวันที่ Master List</button>}
              {(selectedDocForHistory.previousDocumentId || selectedDocForHistory.supersededByDocumentId) && <div className="rounded-xl border border-indigo-200 bg-indigo-50 p-3 text-sm">
                {selectedDocForHistory.previousDocumentId && <button type="button" className="text-indigo-700 underline font-bold mr-4" onClick={() => { const linked = revisionDocuments.find(doc => doc.id === selectedDocForHistory.previousDocumentId); if (linked) setSelectedDocForHistory(linked); else alert('ไม่พบทะเบียนรหัสเดิม'); }}>ดูประวัติรหัสเดิม {selectedDocForHistory.previousDocNo}</button>}
                {selectedDocForHistory.supersededByDocumentId && <button type="button" className="text-indigo-700 underline font-bold" onClick={() => { const linked = revisionDocuments.find(doc => doc.id === selectedDocForHistory.supersededByDocumentId); if (linked) setSelectedDocForHistory(linked); else alert('ไม่พบทะเบียนรหัสใหม่'); }}>ดูรหัสใหม่ {selectedDocForHistory.supersededByDocNo}</button>}
                <div className="mt-1 text-slate-600">ประวัติแต่ละรหัสเก็บแยกกัน เพื่อรักษา Revision และวันที่เดิม</div>
              </div>}
              {/* Top Summary Banner */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3.5 bg-gradient-to-r from-indigo-50/80 to-slate-50 border border-indigo-200/80 rounded-xl">
                <div>
                  <span className="text-slate-500 block text-[10px] uppercase font-bold">Revision ล่าสุด (Active):</span>
                  <span className="font-black text-base text-indigo-900 font-mono flex items-center gap-1.5">
                    Rev.{selectedDocForHistory.currentRevision}
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-sans font-bold border border-emerald-300">
                      ใช้งานอยู่
                    </span>
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 block text-[10px] uppercase font-bold">วันที่มีผลบังคับใช้ฉบับปัจจุบัน:</span>
                  <span className="font-bold text-slate-800 font-mono text-xs">{selectedDocForHistory.effectiveDate}</span>
                </div>
                <div>
                  <span className="text-slate-500 block text-[10px] uppercase font-bold">จำนวน Revision ทั้งหมด:</span>
                  <span className="font-bold text-slate-800 text-xs">
                    {selectedDocForHistory.revisionHistory.length} ฉบับที่มีข้อมูลในทะเบียน
                  </span>
                </div>
              </div>

              {/* Revision Comparison & Summary Table */}
              <div className="space-y-2">
                <h4 className="font-bold text-slate-900 text-xs uppercase tracking-wide flex items-center gap-1.5">
                  <FileSpreadsheet className="w-4 h-4 text-indigo-600" />
                  ตารางเปรียบเทียบประวัติ Revision ทั้งหมด (Revision History Summary):
                </h4>
                
                <div className="border border-slate-200 rounded-xl overflow-hidden shadow-2xs">
                  <table className="w-full text-xs text-left border-collapse">
                    <thead>
                      <tr className="bg-slate-100/80 border-b border-slate-200 text-slate-700 font-bold text-[11px]">
                        <th className="p-2.5 text-center w-16">Revision</th>
                        <th className="p-2.5 w-24 text-center">วันที่มีผล</th>
                        <th className="p-2.5 w-28 text-center">DAR อ้างอิง</th>
                        <th className="p-2.5">เหตุผลและรายละเอียดการเปลี่ยนแปลง</th>
                        <th className="p-2.5 w-28 text-center">สถานะ</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {selectedDocForHistory.revisionHistory.map((item) => (
                        <tr
                          key={item.rev}
                          className={item.status === 'ACTIVE' ? 'bg-indigo-50/40 font-medium' : 'hover:bg-slate-50'}
                        >
                          <td className="p-2.5 text-center font-mono font-bold">
                            <span className={`px-2 py-0.5 rounded text-xs ${
                              item.status === 'ACTIVE'
                                ? 'bg-indigo-600 text-white'
                                : 'bg-slate-200 text-slate-800'
                            }`}>
                              Rev.{item.rev}
                            </span>
                          </td>
                          <td className="p-2.5 text-center font-mono text-[11px] text-slate-700">
                            {item.effectiveDate}
                          </td>
                          <td className="p-2.5 text-center font-mono font-bold text-indigo-700 text-[11px]">
                            {item.darNo}
                          </td>
                          <td className="p-2.5 text-slate-800">
                            {item.reason}
                          </td>
                          <td className="p-2.5 text-center">
                            {item.status === 'ACTIVE' && (
                              <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                                <CheckCircle2 className="w-3 h-3" /> ฉบับปัจจุบัน
                              </span>
                            )}
                            {item.status === 'SUPERSEDED' && (
                              <span className="inline-block text-[10px] font-medium px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-300">
                                ยกเลิกตามรอบ
                              </span>
                            )}
                            {item.status === 'OBSOLETE' && (
                              <span className="inline-block text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 border border-rose-300">
                                ยกเลิก
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Timeline Detail Cards */}
              <div className="space-y-3 pt-2">
                <h4 className="font-bold text-slate-900 text-xs uppercase tracking-wide flex items-center gap-1.5">
                  <Clock className="w-4 h-4 text-slate-600" />
                  ไทม์ไลน์บันทึกรายละเอียดแต่ละ Revision (Detailed Timeline):
                </h4>

                <div className="relative pl-6 space-y-4 before:absolute before:left-2 before:top-2 before:bottom-2 before:w-0.5 before:bg-slate-200">
                  {selectedDocForHistory.revisionHistory.map((revItem) => (
                    <div
                      key={revItem.rev}
                      className={`relative space-y-2 p-4 rounded-xl border transition-all ${
                        revItem.status === 'ACTIVE'
                          ? 'bg-white border-indigo-300 shadow-sm ring-1 ring-indigo-200'
                          : 'bg-slate-50/80 border-slate-200'
                      }`}
                    >
                      <div className={`absolute -left-[23px] top-4 w-3.5 h-3.5 rounded-full border-2 border-white ${
                        revItem.status === 'ACTIVE' ? 'bg-indigo-600 ring-2 ring-indigo-300' : 'bg-slate-400'
                      }`}></div>

                      <div className="flex items-center justify-between flex-wrap gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-black text-xs px-2.5 py-0.5 bg-slate-900 text-white rounded-md">
                            Rev.{revItem.rev}
                          </span>
                          <span className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full ${
                            revItem.status === 'ACTIVE' 
                              ? 'bg-emerald-100 text-emerald-800 border border-emerald-300' 
                              : revItem.status === 'OBSOLETE'
                                ? 'bg-rose-100 text-rose-800 border border-rose-300'
                                : 'bg-slate-200 text-slate-700'
                          }`}>
                            {revItem.status === 'ACTIVE' ? '🟢 ฉบับบังคับใช้อยู่ (Active)' : revItem.status === 'OBSOLETE' ? '🔴 ยกเลิกแล้ว (Obsolete)' : '⚪ ถูกทดแทนโดยฉบับใหม่ (Superseded)'}
                          </span>
                        </div>
                        <span className="text-[11px] font-mono text-slate-500 bg-white px-2 py-0.5 rounded border border-slate-200">
                          วันที่มีผล: <strong>{revItem.effectiveDate}</strong>
                        </span>
                      </div>

                      <div className="bg-white p-3 rounded-lg border border-slate-200 space-y-1">
                        <span className="text-[11px] text-slate-500 font-semibold block">เหตุผลและรายละเอียดการเปลี่ยนแปลง:</span>
                        <p className="text-xs text-slate-800 leading-relaxed font-medium">
                          {revItem.reason}
                        </p>
                      </div>

                      <div className="flex items-center justify-between text-[11px] text-slate-600 pt-2 border-t border-slate-200 flex-wrap gap-2">
                        <div className="flex items-center gap-4">
                          <span>ใบคำขอ DAR: <strong className="font-mono text-indigo-700">{revItem.darNo}</strong></span>
                          <span>ผู้บันทึกขึ้นทะเบียน: <strong>{revItem.registeredBy}</strong></span>
                        </div>
                        <span className="text-[10px] text-slate-400 font-mono">
                          เก็บบันทึกประวัติฉบับควบคุมโดย DCC
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

            </div>

            <div className="p-4 bg-slate-50 border-t border-slate-200 flex justify-between items-center">
              <div className="text-[11px] text-slate-500">
                ระบบควบคุมประวัติการแก้ไขและ Revision Trail ตามข้อกำหนด ISO 9001:2015 ข้อ 7.5.3
              </div>
              <button
                type="button"
                id="btn-close-doc-history-footer"
                onClick={() => setSelectedDocForHistory(null)}
                className="px-5 py-2 bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold rounded-xl cursor-pointer shadow-xs transition-colors"
              >
                ปิดหน้าต่าง
              </button>
            </div>

          </div>
        </div>
      )}

      {/* Quick Distribute Modal */}
      {quickDistributeDoc && (
        <div
          id="quick-distribute-modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setQuickDistributeDoc(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs overflow-y-auto"
        >
          <div className="bg-white rounded-2xl max-w-lg w-full shadow-2xl border border-slate-200 overflow-hidden animate-in fade-in zoom-in-95 duration-150 my-8">
            
            <div className="bg-gradient-to-r from-cyan-700 to-indigo-800 text-white p-5 flex items-start justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-lg bg-white/20 flex items-center justify-center">
                  <Send className="w-5 h-5 text-white" />
                </div>
                <div>
                  <h3 className="font-bold text-base text-white">
                    แจกจ่ายเอกสารควบคุม (Initiate Distribution)
                  </h3>
                  <p className="text-[11px] text-cyan-100">
                    {quickDistributeDoc.docNo} Rev.{quickDistributeDoc.currentRevision}
                  </p>
                </div>
              </div>
              <button
                type="button"
                id="btn-close-quick-distribute-header"
                onClick={() => setQuickDistributeDoc(null)}
                aria-label="ปิดหน้าต่าง"
                className="text-white/80 hover:text-white p-1.5 rounded-lg hover:bg-white/10 transition-colors cursor-pointer flex items-center gap-1 text-xs"
                title="ปิดหน้าต่าง (Esc)"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-4 text-xs text-slate-800">
              
              {distSuccessMsg ? (
                <div className="p-6 text-center space-y-2">
                  <CheckCircle2 className="w-10 h-10 text-emerald-600 mx-auto" />
                  <h4 className="font-bold text-sm text-slate-900">{distSuccessMsg}</h4>
                  <p className="text-xs text-slate-500">กำลังนำคุณไปยังหน้ารายการแจกจ่าย...</p>
                </div>
              ) : (
                <>
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1">
                    <span className="font-bold text-slate-900">{quickDistributeDoc.docNameTh}</span>
                    <div className="flex items-center justify-between text-[11px] text-slate-500">
                      <span>ประเภท: <strong>{quickDistributeDoc.docType}</strong></span>
                      <span>วันที่มีผล: <strong>{quickDistributeDoc.effectiveDate}</strong></span>
                      <span>อายุสิทธิ์ดาวน์โหลด: <strong className="text-indigo-600">3 วัน</strong></span>
                    </div>
                  </div>

                  {/* Target Department selection */}
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="font-bold text-slate-900 text-xs">
                        เลือกหน่วยงานที่ต้องการแจกจ่ายครั้งนี้ ({targetDepts.length} หน่วยงาน)
                      </label>
                      <span className="text-[10px] text-slate-500">DCC เลือกหรือยกเลิกการเลือกแผนกได้ทุกช่อง</span>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5 max-h-48 overflow-y-auto p-2 border border-slate-200 rounded-xl bg-slate-50/50">
                      {DEPARTMENTS.filter(d => d.id !== 'DCC').map(dept => {
                        const isChecked = targetDepts.includes(dept.id);
                        const isRequiredByDar = (quickDistributeDoc.distributionDepartments || []).some(item => canonicalDistributionDepartment(item.dept) === dept.id);
                        return (
                          <label
                            key={dept.id}
                            className={`flex items-center gap-2 p-2 rounded-lg border text-xs transition-colors ${
                              isChecked ? 'bg-indigo-50 border-indigo-300 text-indigo-900 font-semibold' : 'bg-white border-slate-200 text-slate-700'
                            } ${isDistributing ? 'cursor-not-allowed' : 'cursor-pointer hover:border-cyan-400'}`}
                            title="เลือกเพื่อแจกจ่ายหรือเปิดสิทธิ์รับใหม่เฉพาะแผนกนี้"
                          >
                            <input
                              type="checkbox"
                              checked={isChecked}
                              disabled={isDistributing}
                              onChange={() => setTargetDepts(prev => isChecked ? prev.filter(item => item !== dept.id) : [...prev, dept.id])}
                              className="rounded text-indigo-600 focus:ring-indigo-500 w-3.5 h-3.5"
                            />
                            <span className="truncate">{dept.id}</span>
                            {isRequiredByDar && <span className="ml-auto text-[9px] text-indigo-600">ตาม DAR</span>}
                            {!isRequiredByDar && isChecked && <span className="ml-auto text-[9px] text-cyan-700">DCC เพิ่ม</span>}
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">{existingDistribution ? 'ไฟล์ PDF สำหรับรอบนี้ (ไม่แนบ = ใช้ไฟล์เดิม)' : 'ไฟล์ Controlled Copy ฉบับจริง เลือกพร้อมกันได้หลายไฟล์ *'}</label>
                    <input type="file" disabled={isDistributing || isCheckingPdf} multiple accept="application/pdf,.pdf" onChange={async event => {
                      const files: File[] = Array.from(event.currentTarget.files || []);
                      const input = event.currentTarget;
                      setDistError('');
                      setDistFiles([]);
                      setInvalidPdf(false);
                      if (!files.length) { setDistFiles([]); return; }
                      if (files.some(file => file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf'))) { setInvalidPdf(true); setDistError('ไฟล์ Controlled Copy ทุกไฟล์ต้องเป็น PDF เท่านั้น'); event.target.value = ''; setDistFiles([]); return; }
                      if (files.some(file => file.size > 25 * 1024 * 1024)) { setInvalidPdf(true); setDistError('PDF แต่ละไฟล์ต้องมีขนาดไม่เกิน 25 MB'); event.target.value = ''; setDistFiles([]); return; }
                      if (files.length > 20) { setInvalidPdf(true); setDistError('เลือก PDF ได้สูงสุด 20 ไฟล์ต่อชุดแจกจ่าย'); event.target.value = ''; setDistFiles([]); return; }
                      setIsCheckingPdf(true);
                      try {
                      for (const file of files) await validateDarPdf(file, file.name);
                      const loaded = await Promise.all(files.map(file => new Promise<{ name: string; size: string; type: string; dataUrl: string }>((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = () => resolve({ name: file.name, size: `${(file.size / 1024 / 1024).toFixed(2)} MB`, type: 'application/pdf', dataUrl: String(reader.result) });
                        reader.onerror = () => reject(new Error(`อ่านไฟล์ ${file.name} ไม่สำเร็จ`));
                        reader.readAsDataURL(file);
                      })));
                      setDistFiles(loaded);
                      } catch (error) { setDistFiles([]); setInvalidPdf(true); setDistError(error instanceof Error ? error.message : 'ตรวจสอบไฟล์ไม่สำเร็จ'); input.value = ''; }
                      finally { setIsCheckingPdf(false); }
                    }} className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white" />
                    {distFiles.length > 0 && (
                      <div className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50 p-2 text-[11px] text-emerald-900">
                        <strong>เลือกแล้ว {distFiles.length} ไฟล์:</strong>
                        <ul className="mt-1 list-disc pl-5">{distFiles.map(file => <li key={file.name}>{file.name} ({file.size})</li>)}</ul>
                      </div>
                    )}
                    <p className="mt-1 text-[10px] text-slate-500">ระบบจะประทับตราสีแดง CONTROLLED COPY และชื่อแผนกบนทุกหน้าของ PDF ทุกไฟล์โดยอัตโนมัติ</p>
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      ข้อความ / คำสั่งการแจกจ่าย
                    </label>
                    <textarea
                      rows={2}
                      value={distInstructions}
                      onChange={e => setDistInstructions(e.target.value)}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    />
                  </div>

                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-[11px] text-amber-800 space-y-0.5">
                    <strong>⏳ กฎการแจกจ่าย:</strong>
                    <p>
                      {existingDistribution ? 'เปิดสิทธิ์ 3 วันเฉพาะแผนกที่เลือกในชุดเดิม ไม่สร้างใบแจกจ่ายใหม่ และเก็บลายเซ็นรับครั้งแรกไว้ แผนกที่ไม่เลือกยังคงสิทธิ์เดิม' : 'แจกจ่ายให้แผนกที่เลือกและเปิดสิทธิ์ดาวน์โหลด 3 วัน'}
                    </p>
                  </div>
                  {isDistributing && (
                    <div className="p-3 bg-indigo-50 border border-indigo-200 rounded-xl space-y-2">
                      <div className="flex items-center justify-between gap-3 text-[11px] font-bold text-indigo-900">
                        <span>{distProgressText || 'กำลังดำเนินการ...'}</span>
                        <span className="font-mono">{distProgressPercent}%</span>
                      </div>
                      <div className="h-2.5 bg-indigo-100 rounded-full overflow-hidden">
                        <div className="h-full bg-indigo-600 transition-all duration-300" style={{ width: `${distProgressPercent}%` }} />
                      </div>
                      <p className="text-[10px] text-indigo-700">กรุณาอย่าปิดหน้าต่าง ระบบกำลังอัปโหลดและประทับตรา PDF ทุกไฟล์ตามแผนกที่เลือก</p>
                    </div>
                  )}
                  {distError && <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 font-semibold">{distError}</div>}
                </>
              )}

            </div>

            {!distSuccessMsg && (
              <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
                <button
                  type="button"
                  id="btn-close-quick-distribute-footer"
                  onClick={() => setQuickDistributeDoc(null)}
                  disabled={isDistributing}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  ยกเลิก / ปิดหน้าต่าง
                </button>
                <button
                  type="button"
                  id="btn-confirm-quick-distribute"
                  disabled={targetDepts.length === 0 || (!existingDistribution && distFiles.length === 0) || isDistributing || isCheckingPdf || invalidPdf}
                  onClick={handleConfirmDistribution}
                  className="px-5 py-2 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 disabled:bg-slate-400 rounded-lg shadow-sm flex items-center gap-1.5 cursor-pointer transition-all"
                >
                  <Send className="w-3.5 h-3.5" />
                  {isDistributing ? `${distProgressPercent}% — ${distProgressText || 'กำลังดำเนินการ'}` : `${existingDistribution ? 'เปิดรับเพิ่มในชุดเดิม' : 'ยืนยันการแจกจ่าย'} (${targetDepts.length} แผนก)`}
                </button>
              </div>
            )}

          </div>
        </div>
      )}

      {editingIdentity && currentUser.userRole === 'DCC_ADMIN' && <MasterIdentityModal
        master={editingIdentity} user={currentUser} onClose={() => setEditingIdentity(null)}
        onSaved={code => { setEditingIdentity(null); setDateMessage(`บันทึกรหัสและชื่อเอกสาร ${code} พร้อมประวัติการแก้ไขแล้ว`); }}
      />}
      {editingDates && currentUser.userRole === 'DCC_ADMIN' && <MasterRevisionDatesModal
        document={editingDates} user={currentUser} onClose={() => setEditingDates(null)}
        onSaved={updated => { setEditingDates(null); setDateMessage(`บันทึกวันที่ ${updated.docNo} สำเร็จแล้ว`); if (historyDocument?.id === updated.id) setSelectedDocForHistory(updated); }}
      />}

      {/* Master List Print Preview Modal */}
      {isPrintModalOpen && (
        <MasterListPrintModal
          documents={filteredDocs}
          selectedType={selectedType}
          selectedDept={selectedDept}
          selectedStatus={selectedStatus}
          searchQuery={searchQuery}
          onClose={() => setIsPrintModalOpen(false)}
        />
      )}

    </div>
  );
};


