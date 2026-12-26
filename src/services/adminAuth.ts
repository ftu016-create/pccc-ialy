import { UserRole } from '../types';
import {
  getSharedAdminPinData,
  setSharedAdminPin,
  subscribeToSharedAdminPin,
  DEFAULT_ADMIN_PIN,
} from '../lib/firebase';

const PIN_STORAGE_KEY = 'pccc_ialy_admin_pin_v1';
const ROLE_STORAGE_KEY = 'pccc_ialy_user_role_v1';
const PIN_UPDATED_AT_KEY = 'pccc_ialy_pin_updated_at_v1';

// Default PIN matching atvsld-ialy
export const DEFAULT_PIN = DEFAULT_ADMIN_PIN;

function getApiUrl(endpoint: string): string {
  if (typeof window !== 'undefined') {
    return endpoint;
  }
  return `http://localhost:3000${endpoint}`;
}

function parseTimeMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

type PinChangeCallback = (newPin: string) => void;
type RoleChangeCallback = (newRole: UserRole) => void;

class AdminAuthService {
  private pinCallbacks: Set<PinChangeCallback> = new Set();
  private roleCallbacks: Set<RoleChangeCallback> = new Set();
  private isSyncing = false;
  private cachedPin: string = DEFAULT_PIN;
  private cachedUpdatedAt: string = '';

  constructor() {
    if (typeof window !== 'undefined') {
      const savedPin = localStorage.getItem(PIN_STORAGE_KEY);
      if (savedPin && savedPin.trim().length >= 4) {
        this.cachedPin = savedPin.trim();
      }
      this.cachedUpdatedAt = localStorage.getItem(PIN_UPDATED_AT_KEY) || '';

      // 1. Subscribe to real-time PIN updates from Firestore (single source of truth)
      try {
        subscribeToSharedAdminPin(({ pin, updatedAt }) => {
          this.applyRemotePin(pin, updatedAt);
        });
      } catch (e) {
        console.warn('Could not setup Firestore PIN listener:', e);
      }

      // 2. Reconcile once on startup and when tab regains focus
      window.addEventListener('focus', () => {
        this.fetchRemotePin(false);
      });
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
          this.fetchRemotePin(false);
        }
      });

      this.fetchRemotePin(true);
    }
  }

  private applyRemotePin(remotePin: string, remoteUpdatedAt?: string): void {
    const clean = remotePin.trim();
    if (clean.length < 4) return;

    const remoteMs = parseTimeMs(remoteUpdatedAt);
    const localMs = parseTimeMs(this.cachedUpdatedAt);

    // Prevent older records from overwriting a newer PIN
    if (localMs > 0 && remoteMs > 0 && remoteMs < localMs) {
      return;
    }

    const previousPin = this.getPin();
    this.cachedPin = clean;
    if (remoteUpdatedAt) {
      this.cachedUpdatedAt = remoteUpdatedAt;
    }

    if (typeof window !== 'undefined') {
      localStorage.setItem(PIN_STORAGE_KEY, clean);
      if (remoteUpdatedAt) {
        localStorage.setItem(PIN_UPDATED_AT_KEY, remoteUpdatedAt);
      }
    }

    if (clean !== previousPin) {
      this.pinCallbacks.forEach((cb) => cb(clean));
    }
  }

  getUserRole(): UserRole {
    if (typeof window === 'undefined') return 'viewer';
    const saved = localStorage.getItem(ROLE_STORAGE_KEY);
    return saved === 'admin' ? 'admin' : 'viewer';
  }

  getRole(): UserRole {
    return this.getUserRole();
  }

  setUserRole(role: UserRole): void {
    if (typeof window === 'undefined') return;
    localStorage.setItem(ROLE_STORAGE_KEY, role);
    this.roleCallbacks.forEach((cb) => cb(role));
  }

  getPin(): string {
    if (typeof window !== 'undefined') {
      const pin = localStorage.getItem(PIN_STORAGE_KEY);
      if (pin && pin.trim().length >= 4) {
        return pin.trim();
      }
    }
    return this.cachedPin || DEFAULT_PIN;
  }

  getAuthHeaders(extraHeaders: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { ...extraHeaders };
    if (this.getUserRole() === 'admin') {
      const pin = this.getPin();
      headers['x-admin-pin'] = pin;
      headers['Authorization'] = `Bearer ${pin}`;
    }
    return headers;
  }

  verifyPin(inputPin: string): boolean {
    const current = this.getPin();
    return inputPin.trim() === current;
  }

  async updatePin(oldPin: string, newPin: string): Promise<{ success: boolean; message: string }> {
    const cleanedOld = oldPin.trim();
    const cleanedNew = newPin.trim();

    if (cleanedNew.length < 4) {
      return { success: false, message: 'Mã PIN mới phải từ 4 ký tự trở lên.' };
    }

    if (cleanedNew === cleanedOld) {
      return { success: false, message: 'Mã PIN mới không được trùng với mã PIN hiện tại.' };
    }

    // Refresh freshest PIN from Firestore/server before validating oldPin
    await this.fetchRemotePin(true);
    const currentPin = this.getPin();
    if (cleanedOld !== currentPin) {
      return {
        success: false,
        message: 'Mã PIN cũ không chính xác. Bạn không có quyền đổi mã PIN.',
      };
    }

    const nowIso = new Date().toISOString();

    // 1. Write to Firestore FIRST (primary cross-device real-time source of truth)
    let firestoreOk = false;
    try {
      await setSharedAdminPin(cleanedNew, nowIso);
      firestoreOk = true;
    } catch (fsErr) {
      console.error('Failed to set PIN in Firestore:', fsErr);
    }

    // 2. Also update Express server (/api/admin/pin) if available so backend auth stays in sync
    let serverOk = false;
    try {
      const res = await fetch(getApiUrl('/api/admin/pin'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldPin: cleanedOld, newPin: cleanedNew }),
      });
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const data = await res.json();
        serverOk = Boolean(data?.success);
      }
    } catch (apiErr) {
      // Static deploy (e.g., Vercel) has no Express backend — Firestore alone is sufficient
    }

    if (!firestoreOk && !serverOk) {
      return {
        success: false,
        message: 'Không thể lưu mã PIN mới lên máy chủ đồng bộ. Vui lòng kiểm tra kết nối mạng.',
      };
    }

    this.cachedPin = cleanedNew;
    this.cachedUpdatedAt = nowIso;
    if (typeof window !== 'undefined') {
      localStorage.setItem(PIN_STORAGE_KEY, cleanedNew);
      localStorage.setItem(PIN_UPDATED_AT_KEY, nowIso);
    }
    this.pinCallbacks.forEach((cb) => cb(cleanedNew));

    return {
      success: true,
      message: firestoreOk
        ? 'Đã đổi mã PIN Admin thành công và đồng bộ tới tất cả máy tính!'
        : 'Đã đổi mã PIN trên máy chủ (chưa đồng bộ được lên đám mây Firestore).',
    };
  }

  async fetchRemotePin(force = false): Promise<string | null> {
    if (this.isSyncing && !force) return null;
    this.isSyncing = true;

    try {
      let bestPin: string | null = null;
      let bestUpdatedAt = '';

      // Fetch from Firestore and server API, pick whichever has the newest updatedAt!
      const [fsData, serverData] = await Promise.all([
        getSharedAdminPinData().catch(() => null),
        (async () => {
          try {
            const res = await fetch(getApiUrl(`/api/admin/pin?_t=${Date.now()}`), {
              cache: 'no-store',
            });
            const contentType = res.headers.get('content-type') || '';
            if (res.ok && contentType.includes('application/json')) {
              const json = await res.json();
              if (json?.success && typeof json.pin === 'string' && json.pin.trim().length >= 4) {
                return { pin: json.pin.trim(), updatedAt: String(json.updated_at || '') };
              }
            }
          } catch (_) {}
          return null;
        })(),
      ]);

      const candidates = [fsData, serverData].filter(
        (c): c is { pin: string; updatedAt: string } => Boolean(c && c.pin)
      );

      for (const candidate of candidates) {
        if (!bestPin) {
          bestPin = candidate.pin;
          bestUpdatedAt = candidate.updatedAt;
        } else if (parseTimeMs(candidate.updatedAt) > parseTimeMs(bestUpdatedAt)) {
          bestPin = candidate.pin;
          bestUpdatedAt = candidate.updatedAt;
        }
      }

      if (bestPin) {
        this.applyRemotePin(bestPin, bestUpdatedAt);

        // If server has a newer PIN than Firestore, push it to Firestore to heal split-brain
        if (
          serverData &&
          (!fsData || parseTimeMs(serverData.updatedAt) > parseTimeMs(fsData.updatedAt))
        ) {
          setSharedAdminPin(serverData.pin, serverData.updatedAt || new Date().toISOString()).catch(
            () => {}
          );
        }

        return bestPin;
      }
    } finally {
      this.isSyncing = false;
    }
    return null;
  }

  async verifyPinAsync(inputPin: string): Promise<boolean> {
    const trimmed = inputPin.trim();
    if (!trimmed) return false;

    // Always check remote first so a revoked/changed PIN cannot stay accepted indefinitely
    const remotePin = await this.fetchRemotePin(true);
    if (remotePin) {
      return trimmed === remotePin;
    }

    // Offline fallback: verify against local cache
    return trimmed === this.getPin();
  }

  onPinChange(callback: PinChangeCallback): () => void {
    this.pinCallbacks.add(callback);
    return () => this.pinCallbacks.delete(callback);
  }

  onRoleChange(callback: RoleChangeCallback): () => void {
    this.roleCallbacks.add(callback);
    return () => this.roleCallbacks.delete(callback);
  }

  subscribe(callback: RoleChangeCallback): () => void {
    return this.onRoleChange(callback);
  }

  logout(): void {
    this.setUserRole('viewer');
  }

  login(): void {
    this.setUserRole('admin');
  }
}

export const adminAuthService = new AdminAuthService();
