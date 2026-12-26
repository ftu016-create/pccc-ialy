import React, { useState, useEffect, useRef } from 'react';
import { ReportData, UserRole } from './types';
import { storageService } from './services/storage';
import { adminAuthService } from './services/adminAuth';
import { createNewReport } from './data/defaultData';
import { exportReportToDocx } from './services/exportDocx';
import { exportElementToPdf, generatePdfFilename } from './services/exportPdf';
import { Topbar } from './components/Topbar';
import { ReportForm } from './components/ReportForm';
import { ReportDetailView } from './components/ReportDetailView';
import { ReportHistory } from './components/ReportHistory';
import { PrintPreviewModal } from './components/PrintPreviewModal';
import { StaffManagerModal } from './components/StaffManagerModal';
import { AdminPinModal } from './components/AdminPinModal';
import { DocumentA4Content } from './components/DocumentA4Content';
import { CheckCircle2, AlertCircle } from 'lucide-react';

export default function App() {
  const [reports, setReports] = useState<ReportData[]>(() => storageService.getAllReports());
  const [currentReport, setCurrentReport] = useState<ReportData>(() => {
    const list = storageService.getAllReports();
    return list.length > 0 ? list[0] : createNewReport();
  });
  const [userRole, setUserRole] = useState<UserRole>(() => adminAuthService.getUserRole());
  const [currentView, setCurrentView] = useState<'form' | 'preview' | 'history'>('history');
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveMessageType, setSaveMessageType] = useState<'success' | 'error'>('success');
  const [showPrintPreview, setShowPrintPreview] = useState(false);
  const [showStaffModal, setShowStaffModal] = useState(false);
  const [showPinModal, setShowPinModal] = useState(false);
  const [pinModalMode, setPinModalMode] = useState<'login' | 'change_pin'>('login');
  const [staffDirectory, setStaffDirectory] = useState(() => storageService.getStaffDirectory());

  const isDirtyRef = useRef(isDirty);
  const currentViewRef = useRef(currentView);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  useEffect(() => {
    currentViewRef.current = currentView;
  }, [currentView]);

  const showToast = (msg: string, type: 'success' | 'error' = 'success', duration = 3500) => {
    setSaveMessage(msg);
    setSaveMessageType(type);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setSaveMessage(null);
    }, duration);
  };

  useEffect(() => {
    const unsubscribeAuth = adminAuthService.subscribe((role) => {
      setUserRole(role);
      if (role === 'viewer' && currentViewRef.current === 'form') {
        setCurrentView('history');
      }
    });

    const unsubscribeStaff = storageService.subscribeStaff(() => {
      setStaffDirectory(storageService.getStaffDirectory());
    });

    const unsubscribeSync = storageService.subscribeSyncStatus((status) => {
      if (status.state === 'error' && status.message) {
        showToast(status.message, 'error', 5000);
      }
    });

    const unsubscribeStorage = storageService.subscribe(() => {
      const updatedList = storageService.getAllReports();
      setReports(updatedList);
      setCurrentReport((prev) => {
        const found = updatedList.find((r) => r.id === prev.id);
        if (!found) {
          // If the currently viewed report was deleted on another device (or locally),
          // switch gracefully instead of keeping a deleted ghost copy
          if (updatedList.length > 0) {
            if (!isDirtyRef.current && currentViewRef.current === 'preview') {
              setCurrentView('history');
            }
            return isDirtyRef.current ? prev : updatedList[0];
          }
          if (!isDirtyRef.current) {
            if (currentViewRef.current === 'preview') {
              setCurrentView('history');
            }
            return createNewReport();
          }
          return prev;
        }

        // Update current report when remote changes arrive (if user isn't actively editing)
        if (!isDirtyRef.current) {
          const prevPhotosLen = (prev.photos || []).reduce((sum, p) => sum + (p.imageData?.length || 0), 0);
          const foundPhotosLen = (found.photos || []).reduce((sum, p) => sum + (p.imageData?.length || 0), 0);
          const prevPdfsLen = (prev.attachedPdfs || []).reduce((sum, p) => sum + (p.pdfData?.length || 0) + (p.pageImages?.length || 0), 0);
          const foundPdfsLen = (found.attachedPdfs || []).reduce((sum, p) => sum + (p.pdfData?.length || 0) + (p.pageImages?.length || 0), 0);
          if (
            found.updated_at !== prev.updated_at ||
            (found.photos || []).length !== (prev.photos || []).length ||
            (found.attachedPdfs || []).length !== (prev.attachedPdfs || []).length ||
            foundPhotosLen !== prevPhotosLen ||
            foundPdfsLen !== prevPdfsLen
          ) {
            return found;
          }
        }
        return prev;
      });
    });

    return () => {
      unsubscribeAuth();
      unsubscribeStaff();
      unsubscribeSync();
      unsubscribeStorage();
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const refreshReports = () => {
    const updated = storageService.getAllReports();
    setReports(updated);
  };

  const handleOpenAdminLogin = () => {
    setPinModalMode('login');
    setShowPinModal(true);
  };

  const handleChangePin = () => {
    setPinModalMode('change_pin');
    setShowPinModal(true);
  };

  const handleAdminLogout = () => {
    adminAuthService.logout();
    showToast('Đã chuyển về chế độ Đồng nghiệp (Chỉ xem)');
  };

  const handleReportChange = (updated: ReportData) => {
    setCurrentReport(updated);
    setIsDirty(true);
  };

  const handleSaveReport = async () => {
    if (userRole !== 'admin') {
      handleOpenAdminLogin();
      return;
    }
    setIsSaving(true);
    const ok = await storageService.saveReport(currentReport);
    setIsDirty(false);
    setIsSaving(false);
    refreshReports();
    if (ok) {
      showToast(`Đã lưu & đồng bộ biên bản tháng ${currentReport.report_month}!`);
    } else {
      showToast(
        `Đã lưu tạm trên máy tháng ${currentReport.report_month} (chưa đồng bộ được lên đám mây).`,
        'error',
        5000
      );
    }
  };

  const handleNewReport = () => {
    if (userRole !== 'admin') {
      handleOpenAdminLogin();
      return;
    }

    if (isDirty) {
      storageService.saveReport(currentReport);
    }

    const newRep = createNewReport({
      report_month: `${String(new Date().getMonth() + 1).padStart(2, '0')}/${new Date().getFullYear()}`,
    });
    setCurrentReport(newRep);
    setIsDirty(false);
    setCurrentView('form');
  };

  const handleSelectReport = (report: ReportData) => {
    if (isDirty && report.id !== currentReport.id) {
      storageService.saveReport(currentReport);
    }
    const full = storageService.getReportById(report.id) || report;
    setCurrentReport(full);
    setIsDirty(false);

    // Ensure offloaded photos/PDFs are hydrated if this report just arrived from another computer
    storageService.ensureReportHydrated(report.id).then((hydrated) => {
      if (hydrated) {
        setCurrentReport((prev) => (prev.id === hydrated.id && !isDirtyRef.current ? hydrated : prev));
      }
    });
  };

  const handleExportWord = async () => {
    let target = currentReport;
    if (userRole === 'admin') {
      if (isDirty) {
        await storageService.saveReport(currentReport);
        setIsDirty(false);
        refreshReports();
      }
    } else {
      const hydrated = await storageService.ensureReportHydrated(currentReport.id);
      if (hydrated) target = hydrated;
    }
    showToast('Đang tải file Word (.docx)...', 'success', 2500);
    await exportReportToDocx(target);
  };

  const handleExportPdf = async () => {
    setIsExportingPdf(true);
    showToast('Đang tạo file PDF...', 'success', 4000);
    try {
      let target = currentReport;
      if (userRole === 'admin') {
        if (isDirty) {
          await storageService.saveReport(currentReport);
          setIsDirty(false);
          refreshReports();
        }
      } else {
        const hydrated = await storageService.ensureReportHydrated(currentReport.id);
        if (hydrated) target = hydrated;
      }

      const docEl = document.getElementById('detail-document-canvas') ||
                    document.getElementById('print-document') ||
                    document.getElementById('global-pdf-document');

      if (docEl) {
        const filename = generatePdfFilename(target);
        await exportElementToPdf(docEl, filename, target);
        showToast('Đã tải xong file PDF!');
      } else {
        handlePreviewPrint(target);
      }
    } catch (err) {
      console.error('Error downloading PDF:', err);
      handlePreviewPrint();
    } finally {
      setIsExportingPdf(false);
    }
  };

  const handlePreviewPrint = (report?: ReportData) => {
    if (report) {
      setCurrentReport(report);
      storageService.ensureReportHydrated(report.id).then((hydrated) => {
        if (hydrated) {
          setCurrentReport((prev) => (prev.id === hydrated.id ? hydrated : prev));
        }
      });
    }
    setShowPrintPreview(true);
  };

  const handleStaffUpdated = () => {
    setStaffDirectory(storageService.getStaffDirectory());
  };

  return (
    <div className="min-h-screen bg-[#f8fafc] text-slate-900 flex flex-col font-sans">
      {/* Navigation Topbar with atvsld-ialy layout */}
      <Topbar
        currentView={currentView}
        onNavigate={(view) => {
          if (isDirty && userRole === 'admin') {
            storageService.saveReport(currentReport);
            setIsDirty(false);
            refreshReports();
          }
          if (view === 'form' && userRole !== 'admin') {
            handleOpenAdminLogin();
            return;
          }
          setCurrentView(view);
        }}
        currentReport={currentReport}
        reportsList={reports}
        onSelectReport={handleSelectReport}
        onNewReport={handleNewReport}
        onSaveReport={handleSaveReport}
        onPreviewPrint={() => handlePreviewPrint()}
        onExportWord={handleExportWord}
        onExportPdf={handleExportPdf}
        isExportingPdf={isExportingPdf}
        onOpenStaffModal={() => setShowStaffModal(true)}
        userRole={userRole}
        onOpenAdminLogin={handleOpenAdminLogin}
        onAdminLogout={handleAdminLogout}
        onChangePin={handleChangePin}
        isDirty={isDirty}
        isSaving={isSaving}
        saveMessage={saveMessage}
      />

      {/* Floating Toast Notification */}
      {saveMessage && (
        <div
          className={`fixed bottom-6 right-6 z-50 flex items-center gap-2 px-4 py-2.5 text-white text-xs font-semibold rounded-2xl shadow-xl border animate-in fade-in slide-in-from-bottom-2 duration-200 ${
            saveMessageType === 'error'
              ? 'bg-rose-700 border-rose-500'
              : 'bg-slate-900 border-slate-700'
          }`}
        >
          {saveMessageType === 'error' ? (
            <AlertCircle className="w-4 h-4 text-rose-200 shrink-0" />
          ) : (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          )}
          <span>{saveMessage}</span>
        </div>
      )}

      {/* Main View Area */}
      <main className="flex-1 pb-16">
        {currentView === 'form' && (
          <ReportForm
            data={currentReport}
            onChange={handleReportChange}
            onSave={handleSaveReport}
            onViewDetail={() => setCurrentView('preview')}
            onExportWord={handleExportWord}
            onPreviewPrint={() => handlePreviewPrint()}
            staffDirectory={staffDirectory}
            userRole={userRole}
            onOpenAdminLogin={handleOpenAdminLogin}
          />
        )}

        {currentView === 'preview' && (
          <ReportDetailView
            report={currentReport}
            onBackToHistory={() => setCurrentView('history')}
            onEdit={() => {
              if (userRole === 'admin') {
                setCurrentView('form');
              } else {
                handleOpenAdminLogin();
              }
            }}
            onExportWord={handleExportWord}
            onPrint={() => handlePreviewPrint()}
            userRole={userRole}
            onOpenAdminLogin={handleOpenAdminLogin}
            onUpdateReport={(updated) => {
              setCurrentReport(updated);
              refreshReports();
            }}
          />
        )}

        {currentView === 'history' && (
          <ReportHistory
            reports={reports}
            onSelectReport={(rep) => {
              handleSelectReport(rep);
              setCurrentView('form');
            }}
            onViewReportDetail={(rep) => {
              handleSelectReport(rep);
              setCurrentView('preview');
            }}
            onNewReport={handleNewReport}
            onPreviewPrint={(rep) => handlePreviewPrint(rep)}
            onRefresh={refreshReports}
            onShowToast={showToast}
            userRole={userRole}
            onOpenAdminLogin={handleOpenAdminLogin}
          />
        )}
      </main>

      {/* Off-screen A4 Document for instant 1-click PDF download */}
      <div className="fixed -left-[9999px] top-0 pointer-events-none" aria-hidden="true">
        <DocumentA4Content report={currentReport} id="global-pdf-document" />
      </div>

      {/* Print Preview & PDF Modal */}
      {showPrintPreview && (
        <PrintPreviewModal
          report={currentReport}
          onClose={() => setShowPrintPreview(false)}
        />
      )}

      {/* Personnel Directory Modal */}
      {showStaffModal && (
        <StaffManagerModal
          onClose={() => setShowStaffModal(false)}
          onUpdate={handleStaffUpdated}
        />
      )}

      {/* Admin PIN Authentication & Change PIN Modal */}
      {showPinModal && (
        <AdminPinModal
          isOpen={true}
          mode={pinModalMode}
          initialMode={pinModalMode}
          onClose={() => setShowPinModal(false)}
          onSuccess={() => {
            setShowPinModal(false);
            if (pinModalMode === 'login') {
              setSaveMessage('Đăng nhập Quản trị viên thành công!');
            } else {
              setSaveMessage('Đổi mã PIN Quản trị viên thành công (Đã đồng bộ sang máy khác)!');
            }
            setTimeout(() => setSaveMessage(null), 3000);
          }}
          onChangePinClick={() => setPinModalMode('change_pin')}
        />
      )}
    </div>
  );
}
