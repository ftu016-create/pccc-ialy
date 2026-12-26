import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  collection,
  getDocs,
  deleteDoc,
  onSnapshot,
  getDocFromServer,
  query,
  limit,
  Firestore,
} from 'firebase/firestore';
import { ReportData, InspectionPhoto, AttachedDocument, AttachmentItem, Person } from '../types';

export const DEFAULT_ADMIN_PIN = 'ialy2026';

export const firebaseConfig = {
  projectId: 'gen-lang-client-0778830071',
  appId: '1:234782235959:web:35ef8bf839ecc785faceb2',
  apiKey: 'AIzaSyB635oHSqG6izNaCCVXnkOYyyivQuAkxok',
  authDomain: 'gen-lang-client-0778830071.firebaseapp.com',
  firestoreDatabaseId: 'ai-studio-binbnkimtrapcccc-ff7e2d63-680f-46a0-a252-2cd6373b0f3d',
  storageBucket: 'gen-lang-client-0778830071.firebasestorage.app',
  messagingSenderId: '234782235959',
};

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const db: Firestore = getFirestore(app, firebaseConfig.firestoreDatabaseId);

// Structured Firestore error handling (matching integration guidelines)
export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: null,
      email: null,
      emailVerified: null,
      isAnonymous: null,
      tenantId: null,
      providerInfo: [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// Validate connection to Firestore on initialization
async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'app_settings', 'system_config'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Firebase client is offline. Please check your network or Firebase configuration.');
    }
  }
}
if (typeof window !== 'undefined') {
  testConnection();
}

// --- HELPERS FOR SAFE IDS, HASHING & CHUNKING ---

const ASSET_CHUNK_SIZE = 600_000; // 600 KB chars per chunk (safely under 1 MiB Firestore doc limit)
const MAX_CORE_JSON_SIZE = 900_000; // 900 KB chars for core report JSON
const SIGNATURE_OFFLOAD_THRESHOLD = 10_000; // Offload signatures > 10 KB

export interface AssetManifestEntry {
  hash: string;
  chunks: number;
}

export interface RemoteReportMeta {
  report: ReportData;
  updatedAt: string;
  hasOffloadedAssets: boolean;
  assetVersion: string;
  manifest: Record<string, AssetManifestEntry>;
}

export interface SharedPinData {
  pin: string;
  updatedAt: string;
}

export interface StaffMember {
  name: string;
  role: string;
}

function fastStringHash(str: string): string {
  // Fast FNV-1a 32-bit hash combined with length + edge sampling for collision resistance
  let h = 0x811c9dc5;
  const len = str.length;
  const step = Math.max(1, Math.floor(len / 2048));
  for (let i = 0; i < len; i += step) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const tailStart = Math.max(0, len - 64);
  for (let i = tailStart; i < len; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${len}_${(h >>> 0).toString(36)}`;
}

export function sanitizeFirestoreId(rawId: string, fallbackPrefix = 'id'): string {
  const cleaned = String(rawId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  const base = cleaned.length > 0 ? cleaned : `${fallbackPrefix}_${Date.now()}`;
  if (base.length <= 120) return base;
  return `${base.slice(0, 100)}_${fastStringHash(base).replace(/[^a-zA-Z0-9_]/g, '')}`.slice(0, 128);
}

function makeChunkDocId(assetKey: string, chunkIndex: number): string {
  const base = assetKey.replace(/[^a-zA-Z0-9_-]/g, '_');
  const suffix = `_c${chunkIndex}`;
  if (base.length + suffix.length <= 120) {
    return `${base}${suffix}`;
  }
  const shortHash = fastStringHash(assetKey).replace(/[^a-zA-Z0-9_]/g, '');
  return `${base.slice(0, 80)}_${shortHash}${suffix}`.slice(0, 128);
}

function extractReportAssets(report: ReportData): {
  strippedReport: Record<string, unknown>;
  assets: { key: string; value: string; hash: string; chunks: number }[];
  manifest: Record<string, AssetManifestEntry>;
} {
  const assets: { key: string; value: string; hash: string; chunks: number }[] = [];
  const manifest: Record<string, AssetManifestEntry> = {};

  const registerAsset = (key: string, data: string): void => {
    const hash = fastStringHash(data);
    const chunks = Math.max(1, Math.ceil(data.length / ASSET_CHUNK_SIZE));
    manifest[key] = { hash, chunks };
    assets.push({ key, value: data, hash, chunks });
  };

  // Clone top-level report safely without mutating caller's object
  const clone: Record<string, unknown> = { ...report };

  // 1. Photos
  if (Array.isArray(report.photos)) {
    clone.photos = report.photos.map((p: InspectionPhoto) => {
      if (p.imageData && p.imageData.startsWith('data:')) {
        const key = `photo:${p.id}`;
        registerAsset(key, p.imageData);
        return { ...p, imageData: '' };
      }
      return p;
    });
  }

  // 2. Attached PDFs (pdfData + rendered pageImages)
  if (Array.isArray(report.attachedPdfs)) {
    clone.attachedPdfs = report.attachedPdfs.map((pdf: AttachedDocument) => {
      const nextPdf: AttachedDocument = { ...pdf };
      if (pdf.pdfData && pdf.pdfData.startsWith('data:')) {
        const key = `pdfData:${pdf.id}`;
        registerAsset(key, pdf.pdfData);
        nextPdf.pdfData = '';
      }
      if (Array.isArray(pdf.pageImages) && pdf.pageImages.length > 0) {
        nextPdf.pageImages = pdf.pageImages.map((img, idx) => {
          if (img && img.startsWith('data:')) {
            const key = `pdfPage:${pdf.id}:${idx}`;
            registerAsset(key, img);
            return '';
          }
          return img;
        });
      }
      return nextPdf;
    });
  }

  // 3. Attachments (url / thumbnailUrl / dataUrl)
  if (Array.isArray(report.attachments)) {
    clone.attachments = report.attachments.map((att: AttachmentItem) => {
      const nextAtt: AttachmentItem = { ...att };
      if (att.url && att.url.startsWith('data:')) {
        const key = `attUrl:${att.id}`;
        registerAsset(key, att.url);
        nextAtt.url = '';
        if (att.thumbnailUrl === att.url) {
          nextAtt.thumbnailUrl = '__SAME_AS_URL__';
        }
      }
      if (
        att.thumbnailUrl &&
        att.thumbnailUrl !== '__SAME_AS_URL__' &&
        att.thumbnailUrl.startsWith('data:')
      ) {
        const key = `attThumb:${att.id}`;
        registerAsset(key, att.thumbnailUrl);
        nextAtt.thumbnailUrl = '';
      }
      if (att.dataUrl && att.dataUrl.startsWith('data:')) {
        const key = `attDataUrl:${att.id}`;
        registerAsset(key, att.dataUrl);
        nextAtt.dataUrl = '';
      }
      return nextAtt;
    });
  }

  // 4. Signatures (if large data URLs)
  if (Array.isArray(report.people)) {
    clone.people = report.people.map((person: Person) => {
      if (
        person.signatureImage &&
        person.signatureImage.startsWith('data:') &&
        person.signatureImage.length > SIGNATURE_OFFLOAD_THRESHOLD
      ) {
        const key = `personSig:${person.id}`;
        registerAsset(key, person.signatureImage);
        return { ...person, signatureImage: '' };
      }
      return person;
    });
  }

  if (
    report.manager_signature &&
    report.manager_signature.startsWith('data:') &&
    report.manager_signature.length > SIGNATURE_OFFLOAD_THRESHOLD
  ) {
    registerAsset('managerSig', report.manager_signature);
    clone.manager_signature = '';
  }

  return { strippedReport: clone, assets, manifest };
}

function getLocalAssetMap(report?: ReportData | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!report) return map;

  (report.photos || []).forEach((p) => {
    if (p.imageData && p.imageData.startsWith('data:')) {
      map.set(`photo:${p.id}`, p.imageData);
    }
  });
  (report.attachedPdfs || []).forEach((pdf) => {
    if (pdf.pdfData && pdf.pdfData.startsWith('data:')) {
      map.set(`pdfData:${pdf.id}`, pdf.pdfData);
    }
    (pdf.pageImages || []).forEach((img, idx) => {
      if (img && img.startsWith('data:')) {
        map.set(`pdfPage:${pdf.id}:${idx}`, img);
      }
    });
  });
  (report.attachments || []).forEach((att) => {
    if (att.url && att.url.startsWith('data:')) {
      map.set(`attUrl:${att.id}`, att.url);
    }
    if (att.thumbnailUrl && att.thumbnailUrl.startsWith('data:')) {
      map.set(`attThumb:${att.id}`, att.thumbnailUrl);
    }
    if (att.dataUrl && att.dataUrl.startsWith('data:')) {
      map.set(`attDataUrl:${att.id}`, att.dataUrl);
    }
  });
  (report.people || []).forEach((person) => {
    if (person.signatureImage && person.signatureImage.startsWith('data:')) {
      map.set(`personSig:${person.id}`, person.signatureImage);
    }
  });
  if (report.manager_signature && report.manager_signature.startsWith('data:')) {
    map.set('managerSig', report.manager_signature);
  }
  return map;
}

function applyAssetsToReport(report: ReportData, assetsMap: Map<string, string>): ReportData {
  const hydrated: ReportData = { ...report };

  if (Array.isArray(report.photos)) {
    hydrated.photos = report.photos.map((p) => {
      const val = assetsMap.get(`photo:${p.id}`);
      if (val) return { ...p, imageData: val };
      return p;
    });
  }

  if (Array.isArray(report.attachedPdfs)) {
    hydrated.attachedPdfs = report.attachedPdfs.map((pdf) => {
      const nextPdf: AttachedDocument = { ...pdf };
      const dataVal = assetsMap.get(`pdfData:${pdf.id}`);
      if (dataVal) nextPdf.pdfData = dataVal;
      if (Array.isArray(pdf.pageImages) && pdf.pageImages.length > 0) {
        nextPdf.pageImages = pdf.pageImages.map((img, idx) => {
          const pgVal = assetsMap.get(`pdfPage:${pdf.id}:${idx}`);
          return pgVal || img;
        });
      }
      return nextPdf;
    });
  }

  if (Array.isArray(report.attachments)) {
    hydrated.attachments = report.attachments.map((att) => {
      const nextAtt: AttachmentItem = { ...att };
      const urlVal = assetsMap.get(`attUrl:${att.id}`);
      if (urlVal) nextAtt.url = urlVal;
      if (nextAtt.thumbnailUrl === '__SAME_AS_URL__') {
        nextAtt.thumbnailUrl = nextAtt.url || '';
      } else {
        const thumbVal = assetsMap.get(`attThumb:${att.id}`);
        if (thumbVal) nextAtt.thumbnailUrl = thumbVal;
      }
      const dataUrlVal = assetsMap.get(`attDataUrl:${att.id}`);
      if (dataUrlVal) nextAtt.dataUrl = dataUrlVal;
      return nextAtt;
    });
  }

  if (Array.isArray(report.people)) {
    hydrated.people = report.people.map((person) => {
      const sigVal = assetsMap.get(`personSig:${person.id}`);
      if (sigVal) return { ...person, signatureImage: sigVal };
      return person;
    });
  }

  const managerSigVal = assetsMap.get('managerSig');
  if (managerSigVal) {
    hydrated.manager_signature = managerSigVal;
  }

  return hydrated;
}

function parseRemoteReportDoc(docId: string, data: Record<string, any>): RemoteReportMeta | null {
  if (!data || typeof data.dataJson !== 'string') return null;
  try {
    const parsed = JSON.parse(data.dataJson);
    const manifest: Record<string, AssetManifestEntry> =
      parsed && typeof parsed._assetManifest === 'object' && parsed._assetManifest !== null
        ? parsed._assetManifest
        : {};
    delete parsed._assetManifest;

    const updatedAt = String(data.updatedAt || parsed.updated_at || parsed.created_at || '');
    const report: ReportData = {
      ...parsed,
      id: parsed.id || docId,
      updated_at: updatedAt || new Date().toISOString(),
    };

    return {
      report,
      updatedAt,
      hasOffloadedAssets: Boolean(data.hasOffloadedAssets) || Object.keys(manifest).length > 0,
      assetVersion: String(data.assetVersion || ''),
      manifest,
    };
  } catch (e) {
    console.warn('Could not parse report dataJson for doc:', docId, e);
    return null;
  }
}

// --- ADMIN PIN SYNC ---

export async function getSharedAdminPinData(): Promise<SharedPinData | null> {
  const path = 'app_settings/system_config';
  const docRef = doc(db, 'app_settings', 'system_config');

  try {
    const serverSnap = await getDocFromServer(docRef);
    if (serverSnap.exists() && serverSnap.data()?.adminPin) {
      const pin = String(serverSnap.data().adminPin).trim();
      const updatedAt = String(serverSnap.data().updatedAt || '');
      return { pin, updatedAt };
    }
    return null;
  } catch (serverErr) {
    try {
      const snap = await getDoc(docRef);
      if (snap.exists() && snap.data()?.adminPin) {
        const pin = String(snap.data().adminPin).trim();
        const updatedAt = String(snap.data().updatedAt || '');
        return { pin, updatedAt };
      }
      return null;
    } catch (err) {
      console.warn('Chưa lấy được PIN từ Firestore:', err);
      return null;
    }
  }
}

export async function getSharedAdminPin(): Promise<string> {
  const data = await getSharedAdminPinData();
  if (data?.pin) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('pccc_ialy_admin_pin_v1', data.pin);
      }
    } catch (_) {}
    return data.pin;
  }
  return (
    (typeof localStorage !== 'undefined' ? localStorage.getItem('pccc_ialy_admin_pin_v1') : null) ||
    DEFAULT_ADMIN_PIN
  );
}

export async function setSharedAdminPin(newPin: string, updatedAt?: string): Promise<void> {
  const cleanPin = newPin.trim();
  const ts = updatedAt || new Date().toISOString();
  const path = 'app_settings/system_config';

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('pccc_ialy_admin_pin_v1', cleanPin);
      localStorage.setItem('pccc_ialy_pin_updated_at_v1', ts);
    }
  } catch (_) {}

  try {
    const docRef = doc(db, 'app_settings', 'system_config');
    await setDoc(docRef, {
      adminPin: cleanPin,
      updatedAt: ts,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export function subscribeToSharedAdminPin(
  onPinChange: (data: SharedPinData) => void
): () => void {
  const path = 'app_settings/system_config';
  try {
    const docRef = doc(db, 'app_settings', 'system_config');
    return onSnapshot(
      docRef,
      { includeMetadataChanges: false },
      (snap) => {
        if (snap.exists() && snap.data()?.adminPin) {
          const pin = String(snap.data().adminPin).trim();
          const updatedAt = String(snap.data().updatedAt || '');
          onPinChange({ pin, updatedAt });
        }
      },
      (err) => {
        console.warn('Firestore PIN listener error:', path, err);
      }
    );
  } catch (err) {
    console.warn('Không thể khởi tạo theo dõi mã PIN:', err);
    return () => {};
  }
}

// --- STAFF DIRECTORY SYNC ---

export function subscribeToSharedStaff(
  onStaffChange: (staff: StaffMember[], updatedAt: string) => void
): () => void {
  const path = 'app_settings/staff_directory';
  try {
    const docRef = doc(db, 'app_settings', 'staff_directory');
    return onSnapshot(
      docRef,
      { includeMetadataChanges: false },
      (snap) => {
        if (snap.exists() && Array.isArray(snap.data()?.staff)) {
          const raw = snap.data().staff as StaffMember[];
          const cleaned = raw
            .filter((item) => item && typeof item.name === 'string' && item.name.trim().length > 0)
            .map((item) => ({ name: item.name.trim(), role: String(item.role || '').trim() }));
          onStaffChange(cleaned, String(snap.data().updatedAt || ''));
        }
      },
      (err) => {
        console.warn('Firestore staff listener error:', path, err);
      }
    );
  } catch (err) {
    console.warn('Không thể khởi tạo theo dõi danh sách đoàn:', err);
    return () => {};
  }
}

export async function saveStaffToFirestore(staff: StaffMember[]): Promise<void> {
  const path = 'app_settings/staff_directory';
  try {
    const cleaned = staff
      .filter((s) => s && typeof s.name === 'string' && s.name.trim().length > 0)
      .slice(0, 200)
      .map((s) => ({
        name: s.name.trim().slice(0, 120),
        role: String(s.role || 'Thành viên').trim().slice(0, 120),
      }));

    await setDoc(doc(db, 'app_settings', 'staff_directory'), {
      staff: cleaned,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

// --- REPORTS SYNC WITH CHUNKED SUBCOLLECTION ASSETS ---

export async function fetchAllSharedReports(): Promise<RemoteReportMeta[]> {
  const path = 'reports';
  try {
    const q = query(collection(db, path), limit(200));
    const snap = await getDocs(q);
    const items: RemoteReportMeta[] = [];
    snap.forEach((d) => {
      const meta = parseRemoteReportDoc(d.id, d.data());
      if (meta) items.push(meta);
    });
    return items;
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

/**
 * Subscribe to real-time changes for ALL reports (including empty list when last report is deleted!).
 */
export function subscribeToSharedReports(
  onReportsChange: (items: RemoteReportMeta[], fromServer: boolean) => void,
  onError?: (err: Error) => void
): () => void {
  const path = 'reports';
  try {
    const q = query(collection(db, path), limit(200));
    return onSnapshot(
      q,
      { includeMetadataChanges: false },
      (snap) => {
        const items: RemoteReportMeta[] = [];
        snap.forEach((d) => {
          const meta = parseRemoteReportDoc(d.id, d.data());
          if (meta) items.push(meta);
        });
        // Always propagate — even when snap.empty is true (last report deleted!)
        onReportsChange(items, !snap.metadata.fromCache);
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.LIST, path);
        } catch (wrappedErr) {
          if (onError && wrappedErr instanceof Error) {
            onError(wrappedErr);
          }
        }
      }
    );
  } catch (err) {
    const wrapped = err instanceof Error ? err : new Error(String(err));
    if (onError) onError(wrapped);
    return () => {};
  }
}

/**
 * Hydrate offloaded binary assets (photos, PDFs, PDF page images, large signatures)
 * only when missing or hash-mismatched against the local copy.
 */
export async function hydrateReportAssetsFromFirestore(
  meta: RemoteReportMeta,
  localExisting?: ReportData | null
): Promise<ReportData> {
  if (!meta.hasOffloadedAssets) {
    return meta.report;
  }

  const manifestEntries = Object.entries(meta.manifest || {});
  if (manifestEntries.length === 0) {
    return meta.report;
  }

  const localMap = getLocalAssetMap(localExisting);
  const resolvedMap = new Map<string, string>();
  let needsFetch = false;

  for (const [assetKey, entry] of manifestEntries) {
    const localVal = localMap.get(assetKey);
    if (localVal && fastStringHash(localVal) === entry.hash) {
      resolvedMap.set(assetKey, localVal);
    } else {
      needsFetch = true;
    }
  }

  if (!needsFetch) {
    return applyAssetsToReport(meta.report, resolvedMap);
  }

  const safeId = sanitizeFirestoreId(meta.report.id, 'report');
  const assetsPath = `reports/${safeId}/assets`;
  try {
    const snap = await getDocs(collection(db, 'reports', safeId, 'assets'));
    const chunksByKey = new Map<string, { chunkIndex: number; data: string }[]>();

    snap.forEach((d) => {
      const data = d.data();
      if (!data || typeof data.assetKey !== 'string' || typeof data.data !== 'string') return;
      const list = chunksByKey.get(data.assetKey) || [];
      list.push({
        chunkIndex: typeof data.chunkIndex === 'number' ? data.chunkIndex : 0,
        data: data.data,
      });
      chunksByKey.set(data.assetKey, list);
    });

    chunksByKey.forEach((chunks, key) => {
      chunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
      resolvedMap.set(key, chunks.map((c) => c.data).join(''));
    });

    return applyAssetsToReport(meta.report, resolvedMap);
  } catch (err) {
    console.warn(`Lỗi tải dữ liệu ảnh/PDF từ Firestore (${assetsPath}):`, err);
    return applyAssetsToReport(meta.report, resolvedMap);
  }
}

/**
 * Save report to Firestore cleanly:
 * - Splits heavy photos/PDFs/attachments into <= 600KB chunks in /reports/{id}/assets/{chunkId}
 * - Uploads only new/modified chunks, deletes removed chunks
 * - Stores lightweight core JSON + _assetManifest in /reports/{id} (never exceeds 1MB!)
 */
export async function saveReportToFirestore(
  report: ReportData,
  previousManifest?: Record<string, AssetManifestEntry>
): Promise<{ updatedAt: string; assetVersion: string; manifest: Record<string, AssetManifestEntry> }> {
  const safeId = sanitizeFirestoreId(report.id, 'report');
  const reportPath = `reports/${safeId}`;
  const docRef = doc(db, 'reports', safeId);
  const nowIso = report.updated_at || new Date().toISOString();
  const assetVersion = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const { strippedReport, assets, manifest } = extractReportAssets({
    ...report,
    id: safeId,
    updated_at: nowIso,
  });

  const serializedCore = JSON.stringify({
    ...strippedReport,
    _assetManifest: manifest,
  });

  if (serializedCore.length > MAX_CORE_JSON_SIZE) {
    throw new Error(
      `Nội dung văn bản của biên bản quá lớn (${Math.round(serializedCore.length / 1024)} KB, giới hạn ${Math.round(MAX_CORE_JSON_SIZE / 1024)} KB). Vui lòng rút gọn ghi chú.`
    );
  }

  const reportDate = report.header_day
    ? `${report.header_day}/${report.header_month}/${report.header_year}`
    : '';
  const statusVal =
    report.status === 'completed' || report.status === 'in_progress' || report.status === 'draft'
      ? report.status
      : 'draft';

  // Ensure parent document exists BEFORE writing subcollection assets (Master Gate rule!)
  const hasOffloadedAssets = assets.length > 0;
  try {
    const existingSnap = await getDoc(docRef);
    if (!existingSnap.exists()) {
      await setDoc(docRef, {
        id: safeId,
        month: String(report.report_month || '').slice(0, 100),
        reportDate: reportDate.slice(0, 64),
        status: statusVal,
        dataJson: serializedCore,
        hasOffloadedAssets,
        assetVersion: hasOffloadedAssets ? 'pending' : assetVersion,
        updatedAt: nowIso,
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, reportPath);
  }

  // Upload changed/new asset chunks & delete removed ones
  const existingDocIds = new Set<string>();
  const keptDocIds = new Set<string>();

  if (hasOffloadedAssets || (previousManifest && Object.keys(previousManifest).length > 0)) {
    const assetsColRef = collection(db, 'reports', safeId, 'assets');
    let remoteManifest = previousManifest;

    // Fetch existing chunk IDs so we can accurately garbage-collect orphaned chunks
    try {
      const existingChunksSnap = await getDocs(assetsColRef);
      existingChunksSnap.forEach((d) => existingDocIds.add(d.id));
    } catch (err) {
      console.warn('Could not list existing asset chunks before write:', err);
    }

    // Upload chunks for assets that changed or are missing on server
    for (const asset of assets) {
      const prevEntry = remoteManifest?.[asset.key];
      const expectedChunkIds = Array.from({ length: asset.chunks }, (_, idx) =>
        makeChunkDocId(asset.key, idx)
      );
      expectedChunkIds.forEach((cid) => keptDocIds.add(cid));

      const allChunksPresent = expectedChunkIds.every((cid) => existingDocIds.has(cid));
      if (prevEntry && prevEntry.hash === asset.hash && prevEntry.chunks === asset.chunks && allChunksPresent) {
        continue; // Unchanged — skip upload to save bandwidth & quota!
      }

      for (let i = 0; i < asset.chunks; i++) {
        const chunkData = asset.value.slice(i * ASSET_CHUNK_SIZE, (i + 1) * ASSET_CHUNK_SIZE);
        const chunkDocId = makeChunkDocId(asset.key, i);
        const chunkPath = `${reportPath}/assets/${chunkDocId}`;
        try {
          await setDoc(doc(db, 'reports', safeId, 'assets', chunkDocId), {
            id: chunkDocId,
            reportId: safeId,
            assetKey: asset.key.slice(0, 200),
            chunkIndex: i,
            totalChunks: asset.chunks,
            data: chunkData,
            updatedAt: nowIso,
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, chunkPath);
        }
      }
    }
  }

  // Write final parent document AFTER all chunks are uploaded so other devices hydrate atomically
  try {
    await setDoc(docRef, {
      id: safeId,
      month: String(report.report_month || '').slice(0, 100),
      reportDate: reportDate.slice(0, 64),
      status: statusVal,
      dataJson: serializedCore,
      hasOffloadedAssets,
      assetVersion,
      updatedAt: nowIso,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, reportPath);
  }

  // Clean up orphaned/removed asset chunks AFTER parent doc no longer references them
  if (existingDocIds.size > 0) {
    const staleIds = Array.from(existingDocIds).filter((cid) => !keptDocIds.has(cid));
    await Promise.all(
      staleIds.map((cid) =>
        deleteDoc(doc(db, 'reports', safeId, 'assets', cid)).catch((err) =>
          console.warn('Could not delete stale asset chunk:', cid, err)
        )
      )
    );
  }

  return { updatedAt: nowIso, assetVersion, manifest };
}

/**
 * Delete report AND all its subcollection asset chunks from Firestore.
 */
export async function deleteReportFromFirestore(reportId: string): Promise<void> {
  const safeId = sanitizeFirestoreId(reportId, 'report');
  const reportPath = `reports/${safeId}`;

  // 1. Delete all asset chunks in subcollection first
  try {
    const assetsSnap = await getDocs(collection(db, 'reports', safeId, 'assets'));
    if (!assetsSnap.empty) {
      await Promise.all(
        assetsSnap.docs.map((d) =>
          deleteDoc(doc(db, 'reports', safeId, 'assets', d.id)).catch((err) =>
            console.warn('Failed deleting asset chunk:', d.id, err)
          )
        )
      );
    }
  } catch (err) {
    console.warn('Could not list asset chunks during delete:', reportPath, err);
  }

  // 2. Delete the parent report document
  try {
    await deleteDoc(doc(db, 'reports', safeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, reportPath);
  }
}
