import { ReportData, AttachedDocument } from '../types';
import { createNewReport, DEFAULT_STAFF_DIRECTORY } from '../data/defaultData';
import {
  idbGetAllReports,
  idbSaveReport,
  idbSaveAllReports,
  idbDeleteReport,
} from './db';
import {
  subscribeToSharedReports,
  saveReportToFirestore,
  deleteReportFromFirestore,
  hydrateReportAssetsFromFirestore,
  subscribeToSharedStaff,
  saveStaffToFirestore,
  fetchAllSharedReports,
  AssetManifestEntry,
  RemoteReportMeta,
  StaffMember,
} from '../lib/firebase';
import { adminAuthService } from './adminAuth';

const REPORTS_KEY = 'pccc_ialy_reports_v1';
const STAFF_KEY = 'pccc_ialy_staff_directory_v1';
const SYNCED_IDS_KEY = 'pccc_ialy_synced_ids_v2';
const MIGRATED_KEY = 'pccc_ialy_migrated_to_fs_v2';

export type SyncState = 'idle' | 'syncing' | 'synced' | 'error';

export interface SyncStatus {
  state: SyncState;
  message: string | null;
  lastSyncedAt: string | null;
  pendingCount: number;
}

// In-memory cache holding full binary PDF/photo fidelity during session
const memoryReportsCache: Map<string, ReportData> = new Map();
const lastManifestByReport: Map<string, Record<string, AssetManifestEntry>> = new Map();
const lastMetaVersionByReport: Map<string, string> = new Map();

// Guard maps to avoid race conditions between optimistic local writes and snapshots
const pendingSaves: Map<string, string> = new Map(); // reportId -> updated_at ISO
const pendingDeletes: Set<string> = new Set();

let staffCache: StaffMember[] | null = null;
const storageListeners: Set<() => void> = new Set();
const staffListeners: Set<() => void> = new Set();
const syncStatusListeners: Set<(status: SyncStatus) => void> = new Set();

let hasReceivedServerSnapshot = false;
let isMigratingLegacy = false;
let syncStatus: SyncStatus = {
  state: 'idle',
  message: null,
  lastSyncedAt: null,
  pendingCount: 0,
};

function notifyListeners() {
  storageListeners.forEach((fn) => {
    try {
      fn();
    } catch (e) {
      console.warn('Storage listener error:', e);
    }
  });
}

function notifyStaffListeners() {
  staffListeners.forEach((fn) => {
    try {
      fn();
    } catch (e) {
      console.warn('Staff listener error:', e);
    }
  });
}

function setSyncStatus(next: Partial<SyncStatus>) {
  syncStatus = { ...syncStatus, ...next };
  syncStatusListeners.forEach((fn) => {
    try {
      fn(syncStatus);
    } catch (e) {
      console.warn('Sync status listener error:', e);
    }
  });
}

function readSyncedIds(): Set<string> {
  if (typeof localStorage === 'undefined') return new Set();
  try {
    const raw = localStorage.getItem(SYNCED_IDS_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return new Set(arr.filter((x) => typeof x === 'string'));
    }
  } catch (_) {}
  return new Set();
}

function writeSyncedIds(ids: Iterable<string>) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(SYNCED_IDS_KEY, JSON.stringify(Array.from(ids)));
  } catch (_) {}
}

function parseTimeMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function sortReports(list: ReportData[]): ReportData[] {
  return [...list].sort((a, b) => {
    const tA = parseTimeMs(a.updated_at || a.created_at);
    const tB = parseTimeMs(b.updated_at || b.created_at);
    return tB - tA;
  });
}

function persistLocalStorageSafe(all: ReportData[]) {
  if (typeof localStorage === 'undefined') return;
  try {
    const jsonStr = JSON.stringify(all);
    if (jsonStr.length < 3.5 * 1024 * 1024) {
      localStorage.setItem(REPORTS_KEY, jsonStr);
    } else {
      const lightweight = all.map((r) => ({
        ...r,
        photos: (r.photos || []).map((p) => ({
          ...p,
          imageData: p.imageData && p.imageData.length > 120000 ? '' : p.imageData,
        })),
        attachedPdfs: (r.attachedPdfs || []).map((p) => ({
          ...p,
          pdfData: p.pdfData && p.pdfData.length > 150000 ? '' : p.pdfData,
          pageImages: (p.pageImages || []).slice(0, 1),
        })),
      }));
      localStorage.setItem(REPORTS_KEY, JSON.stringify(lightweight));
    }
  } catch (quotaError) {
    try {
      const minimal = all.map((r) => ({
        ...r,
        photos: (r.photos || []).map((p) => ({
          ...p,
          imageData: '',
        })),
        attachedPdfs: (r.attachedPdfs || []).map((p) => ({
          id: p.id,
          name: p.name,
          type: p.type,
          pageCount: p.pageCount || 1,
          uploadedAt: p.uploadedAt,
          includedInExport: p.includedInExport,
        })),
      }));
      localStorage.setItem(REPORTS_KEY, JSON.stringify(minimal));
    } catch (_) {
      // IndexedDB & Firestore maintain complete fidelity
    }
  }
}

function sanitizeReport(report: ReportData): ReportData {
  const r = { ...report };

  if (Array.isArray(r.escape)) {
    r.escape = r.escape
      .filter((esc) => esc.stt !== '2.1' && esc.name?.trim() !== 'pháp ngăn')
      .map((esc) => {
        if (esc.note && esc.note.includes('Hình ảnh minh chứng được lưu tại thư mục')) {
          return { ...esc, note: '' };
        }
        return esc;
      });
  }

  if (Array.isArray(r.fire)) {
    r.fire = r.fire.filter((f) => {
      if (f.stt === '3') return false;
      if (f.id === 'f-3' && !f.name?.trim()) return false;
      return true;
    });
  }

  if (Array.isArray(r.equip)) {
    r.equip = r.equip.map((eq) => {
      if (eq.note && eq.note.includes('Hình ảnh minh chứng được lưu tại thư mục')) {
        return { ...eq, note: '' };
      }
      return eq;
    });
  }

  if (
    r.inspection_areas &&
    (r.inspection_areas.includes('Cửa Nhận Nước') || r.inspection_areas.includes('Cửa Nhận nước'))
  ) {
    r.inspection_areas = r.inspection_areas
      .replace(
        '- NMTĐ Ialy: Gian máy; Gian biến áp; Nhà PK; Trạm 500 kV Ialy; Cửa Nhận Nước.',
        '- NMTĐ Ialy: Gian máy, Gian biến áp, Nhà PK, Trạm 500 kV, Cửa nhận nước.'
      )
      .replace(
        '- NMTĐ Ialy: Gian máy; Gian biến áp; Nhà PK; Trạm 500 kV Ialy; Cửa Nhận nước.',
        '- NMTĐ Ialy: Gian máy, Gian biến áp, Nhà PK, Trạm 500 kV, Cửa nhận nước.'
      );
  }

  return r;
}

function extractBinaryScore(r?: ReportData | null): number {
  if (!r) return 0;
  let score = 0;
  (r.photos || []).forEach((p) => {
    if (p.imageData) score += p.imageData.length;
  });
  (r.attachedPdfs || []).forEach((p) => {
    if (p.pdfData) score += p.pdfData.length;
    (p.pageImages || []).forEach((img) => {
      if (img) score += img.length;
    });
  });
  return score;
}

// Reconcile incoming remote snapshot from Firestore
async function applyRemoteSnapshot(items: RemoteReportMeta[], fromServer: boolean) {
  const remoteIds = new Set<string>();
  const previouslySynced = readSyncedIds();
  const isMigrated =
    typeof localStorage !== 'undefined' && localStorage.getItem(MIGRATED_KEY) === '1';

  // One-time safe migration: if Firestore is completely empty on first launch AND this computer/server
  // has legacy reports created before Firestore sync was wired up, push them once instead of wiping them.
  if (fromServer && items.length === 0 && !isMigrated && !isMigratingLegacy) {
    const legacyCandidates = new Map<string, ReportData>();
    memoryReportsCache.forEach((rep, id) => {
      if (!pendingDeletes.has(id)) legacyCandidates.set(id, rep);
    });

    // Also inspect local server /api/reports for legacy server-only reports
    try {
      const serverRes = await fetch('/api/reports', { cache: 'no-store' });
      const contentType = serverRes.headers.get('content-type') || '';
      if (serverRes.ok && contentType.includes('application/json')) {
        const serverData = await serverRes.json();
        if (Array.isArray(serverData?.reports)) {
          serverData.reports.forEach((rep: ReportData) => {
            if (rep && rep.id && !pendingDeletes.has(rep.id) && !legacyCandidates.has(rep.id)) {
              legacyCandidates.set(rep.id, sanitizeReport(rep));
            }
          });
        }
      }
    } catch (_) {
      // Static deploy without Express server
    }

    if (legacyCandidates.size > 0) {
      isMigratingLegacy = true;
      setSyncStatus({
        state: 'syncing',
        message: `Đang đồng bộ ${legacyCandidates.size} biên bản hiện có lên đám mây...`,
      });
      try {
        for (const rep of legacyCandidates.values()) {
          const stamped: ReportData = {
            ...rep,
            updated_at: rep.updated_at || new Date().toISOString(),
          };
          const res = await saveReportToFirestore(stamped);
          lastManifestByReport.set(stamped.id, res.manifest);
          lastMetaVersionByReport.set(stamped.id, `${res.updatedAt}_${res.assetVersion}`);
          memoryReportsCache.set(stamped.id, stamped);
          idbSaveReport(stamped).catch(() => {});
        }
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(MIGRATED_KEY, '1');
        }
        writeSyncedIds(legacyCandidates.keys());
        persistLocalStorageSafe(sortReports(Array.from(memoryReportsCache.values())));
        setSyncStatus({
          state: 'synced',
          message: 'Đã đồng bộ dữ liệu lên đám mây thành công!',
          lastSyncedAt: new Date().toISOString(),
        });
        notifyListeners();
      } catch (err) {
        console.error('Legacy migration error:', err);
        setSyncStatus({
          state: 'error',
          message: 'Lỗi đồng bộ dữ liệu cũ lên đám mây. Vui lòng kiểm tra kết nối mạng.',
        });
      } finally {
        isMigratingLegacy = false;
      }
      return;
    }

    // Remote is empty and nothing legacy to migrate — mark migrated cleanly
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(MIGRATED_KEY, '1');
    }
  }

  if (fromServer) {
    hasReceivedServerSnapshot = true;
    if (items.length > 0 && typeof localStorage !== 'undefined') {
      localStorage.setItem(MIGRATED_KEY, '1');
    }
  }

  let changed = false;
  const toHydrate: { meta: RemoteReportMeta; versionKey: string }[] = [];

  for (const meta of items) {
    const id = meta.report.id;
    if (pendingDeletes.has(id)) {
      continue;
    }

    remoteIds.add(id);
    const localPendingTs = pendingSaves.get(id);
    const remoteMs = parseTimeMs(meta.updatedAt);

    // If a newer local save is still in-flight, don't let a stale snapshot overwrite it
    if (localPendingTs && remoteMs < parseTimeMs(localPendingTs)) {
      continue;
    }

    const existing = memoryReportsCache.get(id);
    const versionKey = `${meta.updatedAt}_${meta.assetVersion}`;
    const prevVersionKey = lastMetaVersionByReport.get(id);

    // Update metadata immediately for snappy cross-device UI sync
    if (!existing || prevVersionKey !== versionKey) {
      // Preserve local binary assets temporarily while hydrating new ones so UI doesn't flash empty images
      const tempMerged: ReportData = { ...sanitizeReport(meta.report) };
      if (existing) {
        if (
          Array.isArray(tempMerged.photos) &&
          Array.isArray(existing.photos)
        ) {
          const existingPhotoMap = new Map(existing.photos.map((p) => [p.id, p.imageData]));
          tempMerged.photos = tempMerged.photos.map((p) => ({
            ...p,
            imageData: p.imageData || existingPhotoMap.get(p.id) || '',
          }));
        }
        if (
          Array.isArray(tempMerged.attachedPdfs) &&
          Array.isArray(existing.attachedPdfs)
        ) {
          const existingPdfMap = new Map(existing.attachedPdfs.map((p) => [p.id, p]));
          tempMerged.attachedPdfs = tempMerged.attachedPdfs.map((p) => {
            const old = existingPdfMap.get(p.id);
            return {
              ...p,
              pdfData: p.pdfData || old?.pdfData || '',
              pageImages:
                p.pageImages && p.pageImages.some((img) => Boolean(img))
                  ? p.pageImages.map((img, idx) => img || old?.pageImages?.[idx] || '')
                  : old?.pageImages || p.pageImages || [],
            };
          });
        }
      }

      memoryReportsCache.set(id, tempMerged);
      lastManifestByReport.set(id, meta.manifest || {});
      changed = true;

      if (meta.hasOffloadedAssets) {
        toHydrate.push({ meta, versionKey });
      } else {
        lastMetaVersionByReport.set(id, versionKey);
        idbSaveReport(tempMerged).catch(() => {});
      }
    }
  }

  // Authoritative deletion propagation when snapshot is confirmed from Firestore server
  if (fromServer) {
    const localIds = Array.from(memoryReportsCache.keys());
    for (const localId of localIds) {
      if (remoteIds.has(localId)) continue;
      if (pendingSaves.has(localId)) continue;

      // Remove if previously synced OR migration already completed (Firestore is authoritative!)
      if (previouslySynced.has(localId) || isMigrated || items.length > 0) {
        memoryReportsCache.delete(localId);
        lastManifestByReport.delete(localId);
        lastMetaVersionByReport.delete(localId);
        idbDeleteReport(localId).catch(() => {});
        changed = true;
      }
    }

    writeSyncedIds(remoteIds);
    setSyncStatus({
      state: syncStatus.pendingCount > 0 ? 'syncing' : 'synced',
      message: null,
      lastSyncedAt: new Date().toISOString(),
    });
  }

  if (changed) {
    persistLocalStorageSafe(sortReports(Array.from(memoryReportsCache.values())));
    notifyListeners();
  }

  // Hydrate full images/PDFs in background for new/updated remote reports
  if (toHydrate.length > 0) {
    for (const { meta, versionKey } of toHydrate) {
      const id = meta.report.id;
      if (pendingDeletes.has(id) || pendingSaves.has(id)) continue;
      try {
        const localExisting = memoryReportsCache.get(id);
        const hydrated = sanitizeReport(
          await hydrateReportAssetsFromFirestore(meta, localExisting)
        );
        // Double-check it wasn't deleted or overwritten while hydrating
        if (pendingDeletes.has(id) || pendingSaves.has(id)) continue;
        memoryReportsCache.set(id, hydrated);
        lastMetaVersionByReport.set(id, versionKey);
        lastManifestByReport.set(id, meta.manifest || {});
        idbSaveReport(hydrated).catch(() => {});
        persistLocalStorageSafe(sortReports(Array.from(memoryReportsCache.values())));
        notifyListeners();
      } catch (hydErr) {
        console.warn('Could not hydrate assets for report:', id, hydErr);
      }
    }
  }
}

// Helper to mirror writes quietly to Express server (if running full-stack)
async function mirrorSaveToExpress(report: ReportData): Promise<void> {
  try {
    const res = await fetch('/api/reports', {
      method: 'POST',
      headers: adminAuthService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ report }),
    });
    // Ignore 404/non-JSON on static deploys (e.g. Vercel)
    if (!res.ok) return;
  } catch (_) {}
}

async function mirrorDeleteToExpress(id: string): Promise<void> {
  try {
    await fetch(`/api/reports/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: adminAuthService.getAuthHeaders(),
    });
  } catch (_) {}
}

// Background initialization
let hasInitializedAsync = false;
let unsubscribeReportsListener: (() => void) | null = null;
let unsubscribeStaffListener: (() => void) | null = null;

async function initAsyncStorage() {
  if (hasInitializedAsync || typeof window === 'undefined') return;
  hasInitializedAsync = true;

  // 1. Hydrate local IndexedDB first for fast instant UI render
  try {
    const idbReports = await idbGetAllReports();
    if (idbReports && idbReports.length > 0) {
      let hasNewData = false;
      idbReports.forEach((rep) => {
        if (!rep || !rep.id || pendingDeletes.has(rep.id)) return;
        const existing = memoryReportsCache.get(rep.id);
        if (
          !existing ||
          parseTimeMs(rep.updated_at) > parseTimeMs(existing.updated_at) ||
          extractBinaryScore(rep) > extractBinaryScore(existing)
        ) {
          memoryReportsCache.set(rep.id, sanitizeReport(rep));
          hasNewData = true;
        }
      });
      if (hasNewData) notifyListeners();
    }
  } catch (err) {
    console.warn('IndexedDB init error:', err);
  }

  // 2. Start real-time Firestore reports subscription (authoritative cross-device sync!)
  if (unsubscribeReportsListener) unsubscribeReportsListener();
  unsubscribeReportsListener = subscribeToSharedReports(
    (items, fromServer) => {
      applyRemoteSnapshot(items, fromServer).catch((e) =>
        console.warn('Error applying remote reports snapshot:', e)
      );
    },
    (err) => {
      console.error('Firestore reports subscription failed:', err);
      setSyncStatus({
        state: 'error',
        message: 'Không thể kết nối đồng bộ đám mây. Đang hiển thị dữ liệu lưu trên máy.',
      });
    }
  );

  // 3. Start real-time Firestore staff directory subscription
  if (unsubscribeStaffListener) unsubscribeStaffListener();
  unsubscribeStaffListener = subscribeToSharedStaff((remoteStaff) => {
    if (Array.isArray(remoteStaff) && remoteStaff.length > 0) {
      staffCache = remoteStaff;
      if (typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem(STAFF_KEY, JSON.stringify(remoteStaff));
        } catch (_) {}
      }
      notifyStaffListeners();
    }
  });
}

if (typeof window !== 'undefined') {
  setTimeout(() => {
    initAsyncStorage();
  }, 0);
}

export const storageService = {
  subscribe(listener: () => void): () => void {
    storageListeners.add(listener);
    return () => storageListeners.delete(listener);
  },

  subscribeStaff(listener: () => void): () => void {
    staffListeners.add(listener);
    return () => staffListeners.delete(listener);
  },

  subscribeSyncStatus(listener: (status: SyncStatus) => void): () => void {
    syncStatusListeners.add(listener);
    listener(syncStatus);
    return () => syncStatusListeners.delete(listener);
  },

  getSyncStatus(): SyncStatus {
    return syncStatus;
  },

  hasLoadedFromServer(): boolean {
    return hasReceivedServerSnapshot;
  },

  getAllReports(): ReportData[] {
    try {
      if (memoryReportsCache.size > 0) {
        return sortReports(Array.from(memoryReportsCache.values()).map(sanitizeReport));
      }

      // If Firestore already confirmed there are 0 reports, DO NOT resurrect from localStorage or auto-seed!
      if (hasReceivedServerSnapshot) {
        return [];
      }

      if (typeof localStorage === 'undefined') return [];
      const data = localStorage.getItem(REPORTS_KEY);
      if (!data) {
        return [];
      }

      const parsed: ReportData[] = JSON.parse(data);
      if (!Array.isArray(parsed)) return [];

      parsed.forEach((r) => {
        if (r && r.id && !pendingDeletes.has(r.id)) {
          memoryReportsCache.set(r.id, sanitizeReport(r));
        }
      });

      return sortReports(Array.from(memoryReportsCache.values()).map(sanitizeReport));
    } catch (e) {
      console.error('Failed to load reports from localStorage', e);
      return sortReports(Array.from(memoryReportsCache.values()).map(sanitizeReport));
    }
  },

  getReportById(id: string): ReportData | null {
    if (memoryReportsCache.has(id)) {
      return memoryReportsCache.get(id)!;
    }
    const all = this.getAllReports();
    return all.find((r) => r.id === id) || null;
  },

  /**
   * Ensure a report's offloaded photos/PDFs are fully hydrated from Firestore before viewing/exporting.
   */
  async ensureReportHydrated(id: string): Promise<ReportData | null> {
    const existing = this.getReportById(id);
    if (!existing) return null;

    const manifest = lastManifestByReport.get(id);
    if (!manifest || Object.keys(manifest).length === 0) {
      return existing;
    }

    try {
      const hydrated = sanitizeReport(
        await hydrateReportAssetsFromFirestore(
          {
            report: existing,
            updatedAt: existing.updated_at || '',
            hasOffloadedAssets: true,
            assetVersion: lastMetaVersionByReport.get(id) || '',
            manifest,
          },
          existing
        )
      );
      memoryReportsCache.set(id, hydrated);
      idbSaveReport(hydrated).catch(() => {});
      notifyListeners();
      return hydrated;
    } catch (err) {
      console.warn('ensureReportHydrated failed:', id, err);
      return existing;
    }
  },

  /**
   * Force pull latest reports list from Firestore server (e.g. manual refresh button).
   */
  async forceSyncFromCloud(): Promise<{ success: boolean; count: number; message: string }> {
    setSyncStatus({ state: 'syncing', message: 'Đang làm mới dữ liệu từ đám mây...' });
    try {
      const items = await fetchAllSharedReports();
      await applyRemoteSnapshot(items, true);
      return {
        success: true,
        count: memoryReportsCache.size,
        message: `Đã đồng bộ ${memoryReportsCache.size} biên bản mới nhất từ đám mây.`,
      };
    } catch (err) {
      setSyncStatus({
        state: 'error',
        message: 'Không thể đồng bộ từ đám mây. Vui lòng thử lại.',
      });
      return {
        success: false,
        count: memoryReportsCache.size,
        message: 'Lỗi kết nối đám mây khi làm mới dữ liệu.',
      };
    }
  },

  saveReport(report: ReportData): Promise<boolean> {
    const now = new Date().toISOString();
    const sanitized = sanitizeReport({
      ...report,
      created_at: report.created_at || now,
      updated_at: now,
    });

    // Mark as pending local save so stale snapshots cannot revert it while uploading
    pendingDeletes.delete(sanitized.id);
    pendingSaves.set(sanitized.id, now);

    // 1. Update in-memory cache immediately with consistent updated_at
    memoryReportsCache.set(sanitized.id, sanitized);

    // 2. Persist locally to IndexedDB (500MB+) and localStorage (quota-safe)
    idbSaveReport(sanitized).catch((e) => console.warn('Failed to save to IndexedDB:', e));
    persistLocalStorageSafe(sortReports(Array.from(memoryReportsCache.values())));

    // 3. Notify UI optimistically
    notifyListeners();

    // 4. Sync to Firestore (primary cross-device database with chunked media) + optional Express mirror
    const nextPending = syncStatus.pendingCount + 1;
    setSyncStatus({
      state: 'syncing',
      message: `Đang đồng bộ biên bản tháng ${sanitized.report_month}...`,
      pendingCount: nextPending,
    });

    const prevManifest = lastManifestByReport.get(sanitized.id);

    return (async () => {
      try {
        const res = await saveReportToFirestore(sanitized, prevManifest);
        lastManifestByReport.set(sanitized.id, res.manifest);
        lastMetaVersionByReport.set(sanitized.id, `${res.updatedAt}_${res.assetVersion}`);

        const syncedIds = readSyncedIds();
        syncedIds.add(sanitized.id);
        writeSyncedIds(syncedIds);
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(MIGRATED_KEY, '1');
        }

        // Mirror quietly to Express server cache (no-op on Vercel)
        mirrorSaveToExpress(sanitized).catch(() => {});

        return true;
      } catch (err) {
        console.error('Lỗi lưu biên bản lên Firestore:', err);
        setSyncStatus({
          state: 'error',
          message:
            err instanceof Error && err.message.includes('quá lớn')
              ? err.message
              : 'Đã lưu trên máy này nhưng chưa đồng bộ được lên đám mây. Kiểm tra mạng và thử lưu lại!',
        });
        return false;
      } finally {
        if (pendingSaves.get(sanitized.id) === now) {
          pendingSaves.delete(sanitized.id);
        }
        const remaining = Math.max(0, syncStatus.pendingCount - 1);
        if (remaining === 0 && syncStatus.state === 'syncing') {
          setSyncStatus({
            state: 'synced',
            message: null,
            lastSyncedAt: new Date().toISOString(),
            pendingCount: 0,
          });
        } else {
          setSyncStatus({ pendingCount: remaining });
        }
      }
    })();
  },

  attachPdfToReport(reportId: string, attachedPdf: AttachedDocument): ReportData | null {
    const report = this.getReportById(reportId);
    if (!report) return null;

    const existingPdfs = report.attachedPdfs || [];
    const filtered = existingPdfs.filter(
      (p) => p.id !== attachedPdf.id && p.name !== attachedPdf.name
    );
    const updatedPdfs = [...filtered, attachedPdf];

    const updatedReport: ReportData = {
      ...report,
      attachedPdfs: updatedPdfs,
      updated_at: new Date().toISOString(),
    };

    this.saveReport(updatedReport);
    return updatedReport;
  },

  deleteReport(id: string): Promise<boolean> {
    // 1. Track pending deletion so stale snapshots never resurrect it
    pendingSaves.delete(id);
    pendingDeletes.add(id);

    // 2. Remove from memory cache, IndexedDB, localStorage (DO NOT call getAllReports()!)
    memoryReportsCache.delete(id);
    lastManifestByReport.delete(id);
    lastMetaVersionByReport.delete(id);
    idbDeleteReport(id).catch(() => {});

    const remaining = sortReports(Array.from(memoryReportsCache.values()));
    persistLocalStorageSafe(remaining);

    const syncedIds = readSyncedIds();
    syncedIds.delete(id);
    writeSyncedIds(syncedIds);

    notifyListeners();

    // 3. Delete from Firestore (including subcollection assets) + Express server
    const nextPending = syncStatus.pendingCount + 1;
    setSyncStatus({
      state: 'syncing',
      message: 'Đang xóa biên bản trên đám mây...',
      pendingCount: nextPending,
    });

    return (async () => {
      try {
        await deleteReportFromFirestore(id);
        mirrorDeleteToExpress(id).catch(() => {});
        return true;
      } catch (err) {
        console.error('Lỗi xóa biên bản trên Firestore:', err);
        setSyncStatus({
          state: 'error',
          message: 'Đã xóa trên máy này nhưng chưa xóa được trên đám mây. Vui lòng thử lại khi có mạng!',
        });
        return false;
      } finally {
        pendingDeletes.delete(id);
        const rem = Math.max(0, syncStatus.pendingCount - 1);
        if (rem === 0 && syncStatus.state === 'syncing') {
          setSyncStatus({
            state: 'synced',
            message: null,
            lastSyncedAt: new Date().toISOString(),
            pendingCount: 0,
          });
        } else {
          setSyncStatus({ pendingCount: rem });
        }
      }
    })();
  },

  duplicateReport(id: string): ReportData | null {
    const target = this.getReportById(id);
    if (!target) return null;

    const now = new Date().toISOString();
    const copy: ReportData = {
      ...JSON.parse(JSON.stringify(target)),
      id: `report-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      report_month: target.report_month + ' (Bản sao)',
      created_at: now,
      updated_at: now,
    };

    this.saveReport(copy);
    return copy;
  },

  getStaffDirectory(): StaffMember[] {
    if (staffCache && staffCache.length > 0) {
      return staffCache;
    }
    try {
      const data = typeof localStorage !== 'undefined' ? localStorage.getItem(STAFF_KEY) : null;
      if (!data) {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(STAFF_KEY, JSON.stringify(DEFAULT_STAFF_DIRECTORY));
        }
        return DEFAULT_STAFF_DIRECTORY;
      }
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed) && parsed.length > 0) {
        staffCache = parsed;
        return parsed;
      }
      return DEFAULT_STAFF_DIRECTORY;
    } catch (e) {
      return DEFAULT_STAFF_DIRECTORY;
    }
  },

  saveStaffDirectory(staff: StaffMember[]): Promise<boolean> {
    staffCache = staff;
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(STAFF_KEY, JSON.stringify(staff));
      } catch (_) {}
    }
    notifyStaffListeners();

    return (async () => {
      try {
        await saveStaffToFirestore(staff);
        // Mirror quietly to Express server
        fetch('/api/staff', {
          method: 'POST',
          headers: adminAuthService.getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ staff }),
        }).catch(() => {});
        return true;
      } catch (err) {
        console.error('Lỗi đồng bộ danh sách đoàn lên Firestore:', err);
        setSyncStatus({
          state: 'error',
          message: 'Đã lưu danh sách đoàn trên máy nhưng chưa đồng bộ được lên đám mây.',
        });
        return false;
      }
    })();
  },

  exportBackupJson(): string {
    const reports = this.getAllReports();
    const staff = this.getStaffDirectory();
    return JSON.stringify({ reports, staff, exported_at: new Date().toISOString() }, null, 2);
  },

  async importBackupJson(
    jsonStr: string
  ): Promise<{ success: boolean; reports?: ReportData[]; message?: string }> {
    try {
      const parsed = JSON.parse(jsonStr);
      let importedReports: ReportData[] = [];
      let failedCount = 0;

      if (Array.isArray(parsed.reports)) {
        const now = new Date().toISOString();
        importedReports = parsed.reports
          .filter((rep: any) => rep && typeof rep === 'object' && rep.id)
          .map((rep: ReportData) =>
            sanitizeReport({
              ...rep,
              updated_at: rep.updated_at || now,
              created_at: rep.created_at || now,
            })
          );

        if (importedReports.length === 0) {
          return {
            success: false,
            message: 'Tệp sao lưu không chứa biên bản hợp lệ nào.',
          };
        }

        // Update local cache & IndexedDB first
        importedReports.forEach((rep) => {
          memoryReportsCache.set(rep.id, rep);
        });
        idbSaveAllReports(importedReports).catch(() => {});
        persistLocalStorageSafe(sortReports(Array.from(memoryReportsCache.values())));
        notifyListeners();

        // Sync every imported report up to Firestore so all machines receive them!
        setSyncStatus({
          state: 'syncing',
          message: `Đang khôi phục & đồng bộ ${importedReports.length} biên bản lên đám mây...`,
        });

        for (const rep of importedReports) {
          const ok = await this.saveReport(rep);
          if (!ok) failedCount++;
        }
      } else {
        return {
          success: false,
          message: 'Tệp sao lưu thiếu danh sách biên bản (reports).',
        };
      }

      if (Array.isArray(parsed.staff) && parsed.staff.length > 0) {
        await this.saveStaffDirectory(parsed.staff);
      }

      if (failedCount > 0) {
        return {
          success: true,
          reports: importedReports,
          message: `Đã nạp ${importedReports.length} biên bản (${failedCount} biên bản chưa đồng bộ được lên đám mây).`,
        };
      }

      return {
        success: true,
        reports: importedReports,
        message: `Đã khôi phục và đồng bộ thành công ${importedReports.length} biên bản lên tất cả máy tính!`,
      };
    } catch (e) {
      console.error('Import failed', e);
      return {
        success: false,
        message: 'Tệp sao lưu không hợp lệ hoặc bị lỗi định dạng JSON.',
      };
    }
  },
};
