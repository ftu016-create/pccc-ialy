import React, { useState } from 'react';
import { ReportData, UserRole } from '../types';
import { Edit3, ZoomIn, ZoomOut, Lock } from 'lucide-react';
import { DocumentA4Content } from './DocumentA4Content';

interface ReportDetailViewProps {
  report: ReportData;
  onEdit: () => void;
  onBackToHistory?: () => void;
  onExportWord?: () => void;
  onPrint?: () => void;
  userRole?: UserRole;
  onOpenAdminLogin?: () => void;
  onUpdateReport?: (updated: ReportData) => void;
}

export const ReportDetailView: React.FC<ReportDetailViewProps> = ({
  report,
  onEdit,
  userRole = 'viewer',
  onOpenAdminLogin,
}) => {
  const [zoom, setZoom] = useState<number>(100);

  return (
    <div className="max-w-6xl mx-auto px-3 sm:px-6 py-4 space-y-4 font-sans">
      {/* Action Bar Header */}
      <div className="bg-white rounded-xl px-4 py-2.5 border border-slate-200 shadow-xs flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {userRole === 'admin' ? (
            <button
              onClick={onEdit}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg transition cursor-pointer"
              title="Chuyển sang màn hình soạn thảo"
            >
              <Edit3 className="w-3.5 h-3.5 text-blue-600" />
              <span>Chỉnh sửa</span>
            </button>
          ) : (
            onOpenAdminLogin && (
              <button
                onClick={onOpenAdminLogin}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-300 rounded-lg transition cursor-pointer shadow-xs"
                title="Đăng nhập Admin để chỉnh sửa"
              >
                <Lock className="w-3.5 h-3.5 text-amber-600" />
                <span>Đăng nhập để sửa</span>
              </button>
            )
          )}

          <div className="h-4 w-px bg-slate-200" />

          <span className="font-bold text-slate-800 text-xs sm:text-sm">
            Biên bản Tháng {report.report_month}
          </span>
        </div>

        {/* Action Buttons: Zoom controls */}
        <div className="flex items-center gap-2">
          <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200 text-xs">
            <button
              onClick={() => setZoom((z) => Math.max(75, z - 10))}
              className="p-1 hover:bg-white rounded text-slate-600 cursor-pointer"
              title="Thu nhỏ"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="px-2 font-mono text-[11px] font-semibold text-slate-600">{zoom}%</span>
            <button
              onClick={() => setZoom((z) => Math.min(125, z + 10))}
              className="p-1 hover:bg-white rounded text-slate-600 cursor-pointer"
              title="Phóng to"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Document View Frame */}
      <div className="overflow-x-auto pb-6 flex justify-center">
        <DocumentA4Content
          report={report}
          id="detail-document-canvas"
          className="rounded-2xl border border-slate-300 origin-top transition-transform duration-150"
          style={{
            transform: zoom !== 100 ? `scale(${zoom / 100})` : undefined,
          }}
        />
      </div>
    </div>
  );
};
