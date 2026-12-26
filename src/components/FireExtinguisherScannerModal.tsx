import React, { useState, useEffect, useRef } from 'react';
import {
  X,
  FileSpreadsheet,
  Upload,
  CheckCircle2,
  AlertTriangle,
  Search,
  ExternalLink,
  Layers,
  ArrowRight,
  Loader2,
  FileText,
  HelpCircle,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import { ReportData } from '../types';

interface FailedExtinguisherItem {
  id: string;
  stt: string;
  code?: string;
  type?: string;
  location: string;
  reason: string;
  rawText: string;
}

interface FireExtinguisherScannerModalProps {
  report: ReportData;
  onClose: () => void;
  onApply: (
    targetSection: 'ialy' | 'ialy_mr' | 'both',
    result: {
      ialyFailed: number;
      ialyMrFailed: number;
      failedItems: FailedExtinguisherItem[];
      autoUpdateNote?: boolean;
    }
  ) => void;
}

const STORAGE_KEY_URL = 'pccc_extinguisher_sheet_url';

export const FireExtinguisherScannerModal: React.FC<FireExtinguisherScannerModalProps> = ({
  report,
  onClose,
  onApply,
}) => {
  const [sheetUrl, setSheetUrl] = useState<string>('');
  const [selectedSheetName, setSelectedSheetName] = useState<string>('');
  const [availableSheets, setAvailableSheets] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Parsed results
  const [parsedRows, setParsedRows] = useState<any[][]>([]);
  const [failedItems, setFailedItems] = useState<FailedExtinguisherItem[]>([]);
  const [totalScanned, setTotalScanned] = useState<number>(0);
  const [targetSection, setTargetSection] = useState<'ialy' | 'ialy_mr' | 'both'>('ialy');
  const [autoUpdateNote, setAutoUpdateNote] = useState<boolean>(true);

  // File upload ref
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Identify current report month string for smart matching
  const currentMonthNum = parseInt(report.header_month || report.start_month || '', 10) || 
    (report.report_month ? parseInt(report.report_month.split('/')[0], 10) : new Date().getMonth() + 1);

  // Load saved sheet URL from localStorage
  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_URL);
      if (saved) {
        setSheetUrl(saved);
      }
    } catch (e) {
      // Ignore localStorage error
    }
  }, []);

  // Normalize string for keyword matching
  const normalize = (str: string) => {
    return (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  };

  // Check if cell/row contains failed keywords
  const checkFailedReason = (text: string): string | null => {
    const norm = normalize(text);

    if (norm.includes('ngoai vung xanh')) {
      return 'Kim áp suất ngoài vùng xanh';
    }
    if (norm.includes('vach do') || norm.includes('kim do') || norm.includes('chi vach do')) {
      return 'Kim áp suất chỉ vạch đỏ';
    }
    if (norm.includes('khong dat') || norm.includes('khong dam bao') || norm.includes('hong hoc')) {
      return 'Không đạt tiêu chuẩn kiểm tra';
    }
    return null;
  };

  // Analyze rows of the selected sheet
  const analyzeSheetData = (rows: any[][], sheetNameHint?: string) => {
    if (!rows || rows.length === 0) {
      setErrorMessage('Trang tính không có dữ liệu để quét.');
      return;
    }

    setParsedRows(rows);
    let countTotal = 0;
    const failures: FailedExtinguisherItem[] = [];

    // Find header row or analyze from row 1
    rows.forEach((row, rIdx) => {
      if (!Array.isArray(row) || row.length === 0) return;

      const rowJoined = row.map((c) => String(c || '').trim()).join(' | ');
      const normRow = normalize(rowJoined);

      // Skip header rows
      if (
        rIdx < 5 &&
        (normRow.includes('stt') ||
          normRow.includes('ten binh') ||
          normRow.includes('vi tri') ||
          normRow.includes('tieu chuan') ||
          normRow.includes('ghi chu'))
      ) {
        return;
      }

      // Check if this row looks like an equipment/extinguisher row
      const hasContent = row.some((c) => String(c || '').trim().length > 0);
      if (!hasContent) return;

      countTotal++;

      // Check for failure keywords in any column
      let detectedReason: string | null = null;
      let reasonDetail = '';

      for (let colIdx = 0; colIdx < row.length; colIdx++) {
        const cellVal = String(row[colIdx] || '').trim();
        const reason = checkFailedReason(cellVal);
        if (reason) {
          detectedReason = reason;
          reasonDetail = cellVal;
          break;
        }
      }

      if (detectedReason) {
        // Try extracting STT, Location, Equipment Type
        const stt = String(row[0] || rIdx + 1).trim();
        const col1 = String(row[1] || '').trim();
        const col2 = String(row[2] || '').trim();
        const col3 = String(row[3] || '').trim();

        // Location usually in col 1, 2, or 3
        let location = col2 || col1 || `Dòng ${rIdx + 1}`;
        let type = col1 || 'Bình chữa cháy';

        failures.push({
          id: `fail-${rIdx}-${Date.now()}`,
          stt,
          type,
          location,
          reason: detectedReason + (reasonDetail && reasonDetail !== detectedReason ? ` (${reasonDetail})` : ''),
          rawText: rowJoined,
        });
      }
    });

    setTotalScanned(countTotal);
    setFailedItems(failures);

    // Auto-select target based on sheet name if mentioned
    const normSheet = normalize(sheetNameHint || selectedSheetName);
    if (normSheet.includes('mr') || normSheet.includes('mo rong')) {
      setTargetSection('ialy_mr');
    } else {
      setTargetSection('ialy');
    }
  };

  // 1. Fetch from Google Sheet URL
  const handleFetchGoogleSheet = async () => {
    if (!sheetUrl.trim()) {
      setErrorMessage('Vui lòng dán đường link Google Sheet vào ô bên dưới.');
      return;
    }

    setErrorMessage(null);
    setIsLoading(true);

    try {
      localStorage.setItem(STORAGE_KEY_URL, sheetUrl.trim());
      const queryParams = new URLSearchParams({
        url: sheetUrl.trim(),
      });
      if (selectedSheetName) {
        queryParams.set('sheet', selectedSheetName);
      }

      const res = await fetch(`/api/fetch-sheet?${queryParams.toString()}`);
      const data = await res.json();

      if (!res.ok || !data.success) {
        throw new Error(
          data.message ||
            'Không thể tải dữ liệu từ Google Sheet. Vui lòng kiểm tra quyền chia sẻ hoặc chọn tải tệp Excel lên.'
        );
      }

      // Parse CSV with SheetJS
      const workbook = XLSX.read(data.csvText, { type: 'string' });
      const firstSheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[firstSheetName];
      const rows: any[][] = XLSX.utils.sheet_to_json(sheet, { header: 1 });

      analyzeSheetData(rows, selectedSheetName || data.sheetName || '');
    } catch (err: any) {
      console.error('Fetch Google Sheet error:', err);
      setErrorMessage(
        err.message ||
          'Không thể kết nối đến Google Sheet. Nếu bảng tính ở chế độ nội bộ, bạn có thể chọn tải file Excel (.xlsx) lên.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  // 2. Parse from local Excel / CSV file
  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setErrorMessage(null);
    setIsLoading(true);

    const reader = new FileReader();
    reader.onload = (evt) => {
      try {
        const buffer = evt.target?.result;
        const workbook = XLSX.read(buffer, { type: 'binary' });

        setAvailableSheets(workbook.SheetNames);

        // Find sheet matching current month
        let matchSheetName = workbook.SheetNames[0];
        const monthPattern = String(currentMonthNum);

        for (const sName of workbook.SheetNames) {
          const normS = normalize(sName);
          if (
            normS.includes(`thang ${monthPattern}`) ||
            normS.includes(`thang ${monthPattern.padStart(2, '0')}`) ||
            normS.includes(`t${monthPattern}`) ||
            normS.includes(`t${monthPattern.padStart(2, '0')}`) ||
            normS === monthPattern ||
            normS === monthPattern.padStart(2, '0')
          ) {
            matchSheetName = sName;
            break;
          }
        }

        setSelectedSheetName(matchSheetName);
        const sheet = workbook.Sheets[matchSheetName];
        const rows: any[][] = XLSX.utils.sheet_to_json(sheet, { header: 1 });

        analyzeSheetData(rows, matchSheetName);
      } catch (err: any) {
        console.error('Read Excel error:', err);
        setErrorMessage('Không thể đọc tệp Excel. Vui lòng đảm bảo tệp định dạng .xlsx, .xls hoặc .csv hợp lệ.');
      } finally {
        setIsLoading(false);
      }
    };

    reader.onerror = () => {
      setErrorMessage('Lỗi khi đọc tệp từ thiết bị.');
      setIsLoading(false);
    };

    reader.readAsBinaryString(file);
  };

  // Apply to report
  const handleApplyToReport = () => {
    const count = failedItems.length;

    let ialyFailed = 0;
    let ialyMrFailed = 0;

    if (targetSection === 'ialy') {
      ialyFailed = count;
    } else if (targetSection === 'ialy_mr') {
      ialyMrFailed = count;
    } else {
      // Both
      ialyFailed = count;
      ialyMrFailed = 0;
    }

    onApply(targetSection, {
      ialyFailed,
      ialyMrFailed,
      failedItems,
      autoUpdateNote,
    });

    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-2xl w-full overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="px-5 py-4 bg-gradient-to-r from-emerald-600 to-teal-700 text-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-white/15 flex items-center justify-center text-white shrink-0">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-base leading-tight">
                Quét số liệu bình chữa cháy từ Google Sheet / Excel
              </h3>
              <p className="text-xs text-emerald-100 font-medium">
                Biên bản tháng: <span className="font-bold underline">{report.report_month || 'Hiện tại'}</span> • Tự động đếm bình không đạt, vạch đỏ, ngoài vùng xanh
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-emerald-100 hover:text-white hover:bg-white/10 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
          {/* Method 1: Google Sheet URL */}
          <div className="bg-slate-50 p-3.5 rounded-xl border border-slate-200 space-y-2.5">
            <label className="text-xs font-bold text-slate-800 flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <ExternalLink className="w-3.5 h-3.5 text-emerald-600" />
                <span>Cách 1: Dán đường link Google Sheet theo dõi</span>
              </span>
              <span className="text-[11px] font-normal text-slate-500">
                (Tự động ghi nhớ link cho các lần sau)
              </span>
            </label>

            <div className="flex items-center gap-2">
              <input
                type="text"
                value={sheetUrl}
                onChange={(e) => setSheetUrl(e.target.value)}
                placeholder="Dán link Google Sheet (VD: https://docs.google.com/spreadsheets/d/...)"
                className="flex-1 px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-emerald-500 outline-hidden font-mono"
              />
              <button
                type="button"
                onClick={handleFetchGoogleSheet}
                disabled={isLoading}
                className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold transition flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50 shadow-2xs"
              >
                {isLoading ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Search className="w-3.5 h-3.5" />
                )}
                <span>Quét link</span>
              </button>
            </div>

            {/* Sheet name hint input */}
            <div className="flex items-center gap-2 pt-1 text-xs">
              <span className="text-slate-600 text-[11px] whitespace-nowrap">Tab tháng cần đọc:</span>
              <input
                type="text"
                value={selectedSheetName}
                onChange={(e) => setSelectedSheetName(e.target.value)}
                placeholder={`VD: Tháng ${currentMonthNum} hoặc T${String(currentMonthNum).padStart(2, '0')}`}
                className="px-2.5 py-1 text-xs bg-white border border-slate-300 rounded-md focus:ring-1 focus:ring-emerald-500 max-w-[200px]"
              />
              <span className="text-[11px] text-slate-400 italic">
                (để trống sẽ tự động lấy tab đầu tiên)
              </span>
            </div>
          </div>

          {/* Method 2: Upload Excel file */}
          <div className="bg-slate-50 p-3.5 rounded-xl border border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <Upload className="w-3.5 h-3.5 text-blue-600" />
                <span>Cách 2: Tải file Excel / CSV từ máy tính</span>
              </div>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Nếu Google Sheet chưa mở quyền xem công khai hoặc mất mạng, bạn có thể tải file Excel trực tiếp.
              </p>
            </div>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isLoading}
              className="px-3.5 py-1.5 bg-white hover:bg-slate-100 border border-slate-300 rounded-lg text-xs font-semibold text-blue-700 shadow-2xs transition cursor-pointer flex items-center gap-1.5 shrink-0"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Chọn file Excel (.xlsx)</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xls,.csv"
              className="hidden"
              onChange={handleFileUpload}
            />
          </div>

          {/* Sheet Selector if multiple sheets found from file */}
          {availableSheets.length > 1 && (
            <div className="flex items-center gap-2 bg-blue-50/70 p-2.5 rounded-lg border border-blue-200 text-xs">
              <Layers className="w-4 h-4 text-blue-600 shrink-0" />
              <span className="font-semibold text-blue-900">Chọn Sheet / Tab tháng:</span>
              <select
                value={selectedSheetName}
                onChange={(e) => {
                  const sName = e.target.value;
                  setSelectedSheetName(sName);
                  if (fileInputRef.current?.files?.[0]) {
                    // re-trigger read
                    handleFileUpload({ target: fileInputRef.current } as any);
                  }
                }}
                className="px-2 py-1 bg-white border border-blue-300 rounded text-xs font-medium text-slate-800"
              >
                {availableSheets.map((s, i) => (
                  <option key={i} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Error Message */}
          {errorMessage && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-800 text-xs flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div className="flex-1">{errorMessage}</div>
            </div>
          )}

          {/* Scan Results Card */}
          {totalScanned > 0 && (
            <div className="border border-slate-200 rounded-xl overflow-hidden bg-white shadow-2xs space-y-3 p-4">
              {/* Summary Stats */}
              <div className="flex items-center justify-between flex-wrap gap-2 pb-3 border-b border-slate-100">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-5 h-5 text-emerald-600" />
                  <span className="text-xs font-bold text-slate-900">
                    Kết quả quét: Đã kiểm tra {totalScanned} bình
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="px-2.5 py-1 bg-emerald-50 text-emerald-800 border border-emerald-200 rounded-lg text-xs font-bold">
                    Đạt: {totalScanned - failedItems.length}
                  </span>
                  <span
                    className={`px-2.5 py-1 rounded-lg text-xs font-bold border ${
                      failedItems.length > 0
                        ? 'bg-rose-50 text-rose-700 border-rose-300 animate-pulse'
                        : 'bg-slate-100 text-slate-700 border-slate-200'
                    }`}
                  >
                    Không đạt: {failedItems.length}
                  </span>
                </div>
              </div>

              {/* Target row selector */}
              <div className="bg-slate-50 p-2.5 rounded-lg border border-slate-200 flex items-center justify-between flex-wrap gap-2 text-xs">
                <span className="font-semibold text-slate-700">Áp dụng số liệu vào mục:</span>
                <div className="flex items-center gap-2">
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="radio"
                      name="target_sec"
                      checked={targetSection === 'ialy'}
                      onChange={() => setTargetSection('ialy')}
                      className="text-emerald-600"
                    />
                    <span>Mục I (NMTĐ Ialy)</span>
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="radio"
                      name="target_sec"
                      checked={targetSection === 'ialy_mr'}
                      onChange={() => setTargetSection('ialy_mr')}
                      className="text-emerald-600"
                    />
                    <span>Mục II (Ialy Mở rộng)</span>
                  </label>
                </div>
              </div>

              {/* Failed Items List */}
              {failedItems.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="text-xs font-bold text-rose-800 flex items-center justify-between">
                    <span>
                      Danh sách {failedItems.length} bình có từ khóa &quot;không đạt / vạch đỏ / ngoài vùng xanh&quot;:
                    </span>
                  </div>
                  <div className="max-h-48 overflow-y-auto border border-rose-200 rounded-lg divide-y divide-rose-100 bg-rose-50/40 text-xs">
                    {failedItems.map((item, idx) => (
                      <div key={item.id} className="p-2 flex items-start justify-between gap-2 hover:bg-rose-100/50">
                        <div className="flex items-start gap-2">
                          <span className="w-5 h-5 rounded-full bg-rose-200 text-rose-800 font-bold text-[10px] flex items-center justify-center shrink-0 mt-0.5">
                            {idx + 1}
                          </span>
                          <div>
                            <div className="font-bold text-slate-900">
                              {item.location || 'Vị trí bình'}
                            </div>
                            <div className="text-[11px] text-slate-600">
                              {item.type || 'Bình chữa cháy'}
                            </div>
                          </div>
                        </div>
                        <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-rose-200/80 text-rose-900 shrink-0">
                          {item.reason}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-800 text-xs text-center font-medium">
                  🎉 Toàn bộ {totalScanned} bình chữa cháy trong sheet đều ở trạng thái ĐẠT tiêu chuẩn (không có bình nào vạch đỏ hoặc ngoài vùng xanh).
                </div>
              )}

              {/* Option to update note */}
              {failedItems.length > 0 && (
                <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={autoUpdateNote}
                    onChange={(e) => setAutoUpdateNote(e.target.checked)}
                    className="rounded text-emerald-600"
                  />
                  <span>
                    Tự động ghi chú vào dòng Phương tiện: <em>&quot;Phát hiện {failedItems.length} bình không đạt (vạch đỏ/ngoài vùng xanh), kiến nghị thay thế.&quot;</em>
                  </span>
                </label>
              )}
            </div>
          )}

          {/* Instruction Box */}
          <div className="p-3 bg-slate-50 rounded-xl border border-slate-200/80 text-[11px] text-slate-500 space-y-1">
            <div className="font-semibold text-slate-700 flex items-center gap-1">
              <HelpCircle className="w-3.5 h-3.5 text-slate-500" />
              <span>Quy tắc thống kê tự động:</span>
            </div>
            <p>
              • Hệ thống tìm các dòng kiểm tra bình chữa cháy chứa cụm từ: <strong className="text-slate-700">&quot;không đạt&quot;</strong>, <strong className="text-slate-700">&quot;vạch đỏ&quot;</strong>, hoặc <strong className="text-slate-700">&quot;ngoài vùng xanh&quot;</strong>.
            </p>
            <p>
              • Khi bấm <strong>&quot;Áp dụng vào biên bản&quot;</strong>, số bình không đạt sẽ được tự động điền vào ô <strong>Không đạt</strong>, và ô <strong>Đạt</strong> sẽ được tự động tính bằng: <em>Tổng số lượng - Số lượng không đạt</em>.
            </p>
          </div>
        </div>

        {/* Footer actions */}
        <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 bg-white border border-slate-200 rounded-xl transition cursor-pointer"
          >
            Đóng
          </button>

          <button
            type="button"
            onClick={handleApplyToReport}
            disabled={totalScanned === 0}
            className="px-4 py-2 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 rounded-xl shadow-sm transition flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
          >
            <span>Áp dụng vào biên bản</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
