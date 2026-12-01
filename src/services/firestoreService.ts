import { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { createDefaultSeatParameters } from '../data/paraguayElectoralData';
import { auth, db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  AuditLog,
  Candidature,
  CandidatureDocument,
  CandidatureModuleType,
  CandidatureSublist,
  DocumentType,
  FiscalizacionChecklist,
  getDefaultPermissionsForRole,
  ListVersion,
  NotificationItem,
  PadronRecord,
  ReviewStatus,
  SeatParameters,
  SystemDirectory,
  UserInvitation,
  UserPermissions,
  UserProfile,
  UserRole,
} from '../types/electoral';

const BOOTSTRAPPED_ADMIN_EMAILS = new Set([
  'fcinmobiliariapy@gmail.com',
  'luistreviso@gmail.com',
]);

export function isBootstrappedAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  return BOOTSTRAPPED_ADMIN_EMAILS.has(email.trim().toLowerCase());
}

export function normalizeInviteId(email: string): string {
  return email.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
}

function makeClientId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${rand}`;
}

function sanitizeDocId(raw: string, fallbackPrefix: string): string {
  const clean = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 120);
  return clean || makeClientId(fallbackPrefix);
}

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

function timestampToMs(val: unknown): number {
  if (!val) return 0;
  if (val instanceof Timestamp) return val.toMillis();
  if (typeof val === 'object' && val !== null) {
    const obj = val as { seconds?: number; toMillis?: () => number };
    if (typeof obj.toMillis === 'function') return obj.toMillis();
    if (typeof obj.seconds === 'number') return obj.seconds * 1000;
  }
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function sortByCreatedDesc<T extends { createdAt?: unknown }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => timestampToMs(b.createdAt) - timestampToMs(a.createdAt));
}

function sortCandidaturesDesc(rows: Candidature[]): Candidature[] {
  return [...rows].sort(
    (a, b) =>
      timestampToMs(b.updatedAt ?? b.createdAt) -
      timestampToMs(a.updatedAt ?? a.createdAt)
  );
}

export function getEffectivePermissions(user: UserProfile | null): UserPermissions {
  if (!user) return { alta: false, baja: false, modificacion: false };
  if (user.role === 'admin') return { alta: true, baja: true, modificacion: true };
  return user.permissions || getDefaultPermissionsForRole(user.role);
}

export function hasAltaPermission(user: UserProfile | null): boolean {
  if (!user || !user.active) return false;
  return getEffectivePermissions(user).alta;
}

export function hasModificacionPermission(user: UserProfile | null): boolean {
  if (!user || !user.active) return false;
  return getEffectivePermissions(user).modificacion;
}

export function hasBajaPermission(user: UserProfile | null): boolean {
  if (!user || !user.active) return false;
  return getEffectivePermissions(user).baja;
}

export interface PadronProgressInfo {
  phase: string;
  completed: number;
  total: number;
}

export interface PadronCatalogDoc {
  id?: string;
  records?: Record<string, unknown>[];
  shardIds?: string[];
  totalCount?: number;
}

export interface PadronStats {
  totalCount: number;
  departments: string[];
  sampleRecords: PadronRecord[];
  tableName?: string;
  tursoNotConfigured?: boolean;
  errorMessage?: string;
  errorCode?: string;
  httpStatus?: number;
}

export interface BootstrapPayload {
  seatParams: SeatParameters | null;
  padronStats: PadronStats;
  candidatures: Candidature[];
  listVersions: ListVersion[];
  auditLogs: AuditLog[];
  notifications: NotificationItem[];
  staffProfiles: UserProfile[];
  userInvitations: UserInvitation[];
}

export class TursoApiError extends Error {
  code?: string;
  status: number;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type PadronRecordsListener = (records: PadronRecord[]) => void;
const padronListeners = new Set<PadronRecordsListener>();

export function subscribePadronRecordsDiscovered(listener: PadronRecordsListener): () => void {
  padronListeners.add(listener);
  return () => {
    padronListeners.delete(listener);
  };
}

function notifyPadronRecordsDiscovered(records: PadronRecord[]): void {
  if (records.length === 0) return;
  for (const listener of padronListeners) {
    listener(records);
  }
}

async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  allowTokenRetry = true
): Promise<T> {
  const token = auth.currentUser ? await auth.currentUser.getIdToken() : '';
  const headers = new Headers(options.headers || {});
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const resp = await fetch(path, {
    ...options,
    headers,
  });

  if (resp.status === 401 && allowTokenRetry && auth.currentUser) {
    try {
      await auth.currentUser.getIdToken(true);
      return await apiRequest<T>(path, options, false);
    } catch {
      // Fall through to normal error handling
    }
  }

  const text = await resp.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { error: text };
    }
  }

  if (!resp.ok) {
    throw new TursoApiError(
      String(parsed.error || `Error de servidor (${resp.status})`),
      resp.status,
      typeof parsed.code === 'string' ? parsed.code : undefined
    );
  }

  return parsed as T;
}

async function syncSystemDirectory(patch: {
  addStaffUid?: string;
  removeStaffUid?: string;
  addCandidatureId?: string;
  removeCandidatureId?: string;
  addInvitationId?: string;
  removeInvitationId?: string;
}): Promise<void> {
  const dirRef = doc(db, 'system_directory', 'main');
  try {
    const snap = await getDoc(dirRef);
    const current: SystemDirectory = snap.exists()
      ? (snap.data() as SystemDirectory)
      : { id: 'main', staffUids: [], candidatureIds: [], invitationIds: [] };

    let staffUids = Array.isArray(current.staffUids) ? [...current.staffUids] : [];
    let candidatureIds = Array.isArray(current.candidatureIds)
      ? [...current.candidatureIds]
      : [];
    let invitationIds = Array.isArray(current.invitationIds)
      ? [...current.invitationIds]
      : [];

    if (patch.addStaffUid && !staffUids.includes(patch.addStaffUid)) {
      staffUids.push(patch.addStaffUid);
    }
    if (patch.removeStaffUid) {
      staffUids = staffUids.filter((id) => id !== patch.removeStaffUid);
    }
    if (patch.addCandidatureId && !candidatureIds.includes(patch.addCandidatureId)) {
      candidatureIds.push(patch.addCandidatureId);
    }
    if (patch.removeCandidatureId) {
      candidatureIds = candidatureIds.filter((id) => id !== patch.removeCandidatureId);
    }
    if (patch.addInvitationId && !invitationIds.includes(patch.addInvitationId)) {
      invitationIds.push(patch.addInvitationId);
    }
    if (patch.removeInvitationId) {
      invitationIds = invitationIds.filter((id) => id !== patch.removeInvitationId);
    }

    staffUids = staffUids.slice(0, 50);
    candidatureIds = candidatureIds.slice(0, 500);
    invitationIds = invitationIds.slice(0, 200);

    if (snap.exists()) {
      await updateDoc(dirRef, {
        staffUids,
        candidatureIds,
        invitationIds,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(dirRef, {
        id: 'main',
        staffUids,
        candidatureIds,
        invitationIds,
        updatedAt: serverTimestamp(),
      });
    }
  } catch {
    // Non-fatal directory sync failure should not block primary workflow
  }
}

async function appendAuditLog(
  actor: UserProfile,
  action: string,
  entityType: string,
  entityId: string,
  summary: string,
  authorizedUids: string[]
): Promise<void> {
  const logId = makeClientId('log');
  const authList = Array.from(new Set([...authorizedUids, actor.uid]))
    .filter(Boolean)
    .slice(0, 50);
  const path = `audit_logs/${logId}`;
  try {
    await setDoc(doc(db, 'audit_logs', logId), {
      id: logId,
      action: action.slice(0, 64),
      entityType: entityType.slice(0, 64),
      entityId: entityId.slice(0, 128),
      summary: summary.slice(0, 400),
      actorUid: actor.uid,
      actorName: (actor.displayName || actor.email).slice(0, 120),
      actorRole: actor.role,
      authorizedUids: authList.length > 0 ? authList : [actor.uid],
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

async function sendNotifications(
  targetUids: string[],
  title: string,
  message: string,
  category: 'CONFIRMACION' | 'REVISION' | 'VENCIMIENTO' | 'SISTEMA'
): Promise<void> {
  const unique = Array.from(new Set(targetUids)).filter(Boolean).slice(0, 30);
  if (unique.length === 0) return;
  try {
    const batch = writeBatch(db);
    for (const targetUid of unique) {
      const notifId = makeClientId('notif');
      batch.set(doc(db, 'notifications', notifId), {
        id: notifId,
        targetUid,
        title: title.slice(0, 140),
        message: message.slice(0, 400),
        category,
        read: false,
        createdAt: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch {
    // Notifications are best-effort; avoid failing candidature save if a targetUid is stale
  }
}

export async function ensureUserProfile(firebaseUser: User): Promise<UserProfile> {
  const uid = firebaseUser.uid;
  const email = (firebaseUser.email || '').trim();
  const isBootAdmin = isBootstrappedAdminEmail(email);
  const userRef = doc(db, 'users', uid);
  const path = `users/${uid}`;

  try {
    const snap = await getDoc(userRef);
    if (snap.exists()) {
      const existing = snap.data() as UserProfile;
      if (isBootAdmin && (existing.role !== 'admin' || !existing.active)) {
        const adminPerms = getDefaultPermissionsForRole('admin');
        await updateDoc(userRef, {
          role: 'admin',
          active: true,
          permissions: adminPerms,
          updatedAt: serverTimestamp(),
        });
        void syncSystemDirectory({ addStaffUid: uid });
        return {
          ...existing,
          role: 'admin',
          active: true,
          permissions: adminPerms,
        };
      }
      if (firebaseUser.displayName && firebaseUser.displayName !== existing.displayName) {
        const cleanName = firebaseUser.displayName.slice(0, 120);
        await updateDoc(userRef, {
          displayName: cleanName,
          updatedAt: serverTimestamp(),
        });
        existing.displayName = cleanName;
      }
      void syncSystemDirectory({ addStaffUid: uid });
      return {
        ...existing,
        permissions: existing.permissions || getDefaultPermissionsForRole(existing.role),
      };
    }

    let inv: UserInvitation | null = null;
    if (email) {
      const invRef = doc(db, 'user_invitations', normalizeInviteId(email));
      const invSnap = await getDoc(invRef).catch(() => null);
      if (invSnap && invSnap.exists()) {
        inv = invSnap.data() as UserInvitation;
      }
    }

    const assignedRole: UserRole = isBootAdmin
      ? 'admin'
      : inv?.role === 'admin' || inv?.role === 'revisor' || inv?.role === 'operador'
        ? inv.role
        : 'operador';
    const assignedActive = isBootAdmin ? true : inv ? Boolean(inv.active) : true;
    const assignedPerms: UserPermissions = isBootAdmin
      ? getDefaultPermissionsForRole('admin')
      : inv?.permissions
        ? {
            alta: Boolean(inv.permissions.alta),
            baja: Boolean(inv.permissions.baja),
            modificacion: Boolean(inv.permissions.modificacion),
          }
        : getDefaultPermissionsForRole('operador');

    const displayName = (
      inv?.displayName ||
      firebaseUser.displayName ||
      email ||
      uid
    ).slice(0, 120);

    const profilePayload = {
      uid,
      email: email || `${uid}@sicce.local`,
      displayName,
      role: assignedRole,
      active: assignedActive,
      permissions: assignedPerms,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    await setDoc(userRef, profilePayload);
    void syncSystemDirectory({ addStaffUid: uid });

    return {
      uid,
      email: profilePayload.email,
      displayName,
      role: assignedRole,
      active: assignedActive,
      permissions: assignedPerms,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function getSystemDirectory(): Promise<SystemDirectory | null> {
  try {
    const snap = await getDoc(doc(db, 'system_directory', 'main'));
    return snap.exists() ? (snap.data() as SystemDirectory) : null;
  } catch {
    return null;
  }
}

export async function fetchBootstrapData(
  currentUser?: UserProfile
): Promise<BootstrapPayload> {
  const uid = currentUser?.uid || auth.currentUser?.uid || '';
  const email = currentUser?.email || auth.currentUser?.email || '';
  const isBootAdmin = isBootstrappedAdminEmail(email);
  const isAdminUser = currentUser?.role === 'admin' || isBootAdmin;

  const seatPromise = getDoc(doc(db, 'seat_parameters', 'anr_2027'))
    .then((snap) => (snap.exists() ? (snap.data() as SeatParameters) : null))
    .catch((err) => handleFirestoreError(err, OperationType.GET, 'seat_parameters/anr_2027'));

  const candQuery = isBootAdmin
    ? collection(db, 'candidatures')
    : query(collection(db, 'candidatures'), where('authorizedUids', 'array-contains', uid));
  const candPromise = getDocs(candQuery)
    .then((snap) => sortCandidaturesDesc(snap.docs.map((d) => d.data() as Candidature)))
    .catch((err) => handleFirestoreError(err, OperationType.LIST, 'candidatures'));

  const verQuery = isBootAdmin
    ? collection(db, 'list_versions')
    : query(collection(db, 'list_versions'), where('authorizedUids', 'array-contains', uid));
  const verPromise = getDocs(verQuery)
    .then((snap) =>
      sortByCreatedDesc(snap.docs.map((d) => d.data() as ListVersion)).slice(0, 300)
    )
    .catch((err) => handleFirestoreError(err, OperationType.LIST, 'list_versions'));

  const auditQuery = isBootAdmin
    ? collection(db, 'audit_logs')
    : query(collection(db, 'audit_logs'), where('authorizedUids', 'array-contains', uid));
  const auditPromise = getDocs(auditQuery)
    .then((snap) =>
      sortByCreatedDesc(snap.docs.map((d) => d.data() as AuditLog)).slice(0, 300)
    )
    .catch((err) => handleFirestoreError(err, OperationType.LIST, 'audit_logs'));

  const notifQuery = query(
    collection(db, 'notifications'),
    where('targetUid', '==', uid)
  );
  const notifPromise = getDocs(notifQuery)
    .then((snap) =>
      sortByCreatedDesc(snap.docs.map((d) => d.data() as NotificationItem)).slice(0, 100)
    )
    .catch((err) => handleFirestoreError(err, OperationType.LIST, 'notifications'));

  const directoryPromise = isAdminUser && !isBootAdmin ? getSystemDirectory() : Promise.resolve(null);

  const padronStatsPromise: Promise<PadronStats> = fetchPadronStats().catch((err) => {
    if (err instanceof TursoApiError && err.code === 'TURSO_NOT_CONFIGURED') {
      return {
        totalCount: 0,
        departments: [],
        sampleRecords: [],
        tursoNotConfigured: true,
      };
    }
    return {
      totalCount: 0,
      departments: [],
      sampleRecords: [],
      errorMessage: err instanceof Error ? err.message : 'Error consultando Turso.',
      errorCode: err instanceof TursoApiError ? err.code : undefined,
      httpStatus: err instanceof TursoApiError ? err.status : undefined,
    };
  });

  const [
    seatParams,
    padronStats,
    candidatures,
    listVersions,
    auditLogs,
    notifications,
    directory,
  ] = await Promise.all([
    seatPromise,
    padronStatsPromise,
    candPromise,
    verPromise,
    auditPromise,
    notifPromise,
    directoryPromise,
  ]);

  let staffProfiles: UserProfile[] = [];
  let userInvitations: UserInvitation[] = [];
  if (isAdminUser && currentUser) {
    [staffProfiles, userInvitations] = await Promise.all([
      fetchAllStaffProfiles(directory, currentUser),
      fetchAllUserInvitations(directory, currentUser),
    ]);
  }

  return {
    seatParams,
    padronStats,
    candidatures,
    listVersions,
    auditLogs,
    notifications,
    staffProfiles,
    userInvitations,
  };
}

export async function seedInitialDataIfNeeded(actor: UserProfile): Promise<{
  seatParams: SeatParameters | null;
  padronRecords: PadronRecord[];
  padronStats: PadronStats;
}> {
  const boot = await fetchBootstrapData(actor);
  let seatParams = boot.seatParams;

  if (!seatParams && actor.role === 'admin') {
    const defaults = createDefaultSeatParameters(actor.uid);
    const saved = await updateSeatParameters(defaults, actor, [actor.uid]);
    seatParams = saved;
  }

  return {
    seatParams,
    padronRecords: boot.padronStats.sampleRecords,
    padronStats: boot.padronStats,
  };
}

// ---------- Turso Read-Only Padrón 2026 Endpoints ----------
export async function fetchPadronStats(): Promise<PadronStats> {
  return apiRequest<PadronStats>('/api/padron/stats');
}

export async function lookupPadronByCedula(cedula: string): Promise<PadronRecord | null> {
  const clean = cedula.replace(/[.\s]/g, '').trim();
  if (!clean || !/^\d+$/.test(clean)) return null;
  const res = await apiRequest<{ record: PadronRecord | null }>(
    `/api/padron/lookup?numero_ced=${encodeURIComponent(clean)}`
  );
  if (res.record) notifyPadronRecordsDiscovered([res.record]);
  return res.record;
}

export async function lookupPadronBatch(cedulas: string[]): Promise<PadronRecord[]> {
  const cleanList = Array.from(
    new Set(
      cedulas
        .map((c) => c.replace(/[.\s]/g, '').trim())
        .filter((c) => /^\d+$/.test(c))
    )
  );
  if (cleanList.length === 0) return [];
  const res = await apiRequest<{ records: PadronRecord[] }>('/api/padron/lookup-batch', {
    method: 'POST',
    body: JSON.stringify({ cedulas: cleanList }),
  });
  notifyPadronRecordsDiscovered(res.records);
  return res.records;
}

export async function searchPadronInTurso(params: {
  q?: string;
  departamento?: string;
  page?: number;
  pageSize?: number;
}): Promise<{ total: number; page: number; pageSize: number; records: PadronRecord[] }> {
  const cleanNumeric = (params.q || '').replace(/[.\s]/g, '').trim();
  if (!cleanNumeric || !/^\d+$/.test(cleanNumeric)) {
    return {
      total: 0,
      page: params.page ?? 1,
      pageSize: params.pageSize ?? 25,
      records: [],
    };
  }
  const sp = new URLSearchParams();
  sp.set('q', cleanNumeric);
  if (params.departamento) sp.set('departamento', params.departamento);
  if (params.page) sp.set('page', String(params.page));
  if (params.pageSize) sp.set('pageSize', String(params.pageSize));
  const res = await apiRequest<{ total: number; page: number; pageSize: number; records: PadronRecord[] }>(
    `/api/padron/search?${sp.toString()}`
  );
  notifyPadronRecordsDiscovered(res.records);
  return res;
}

export async function fetchEligiblePadronFromTurso(params: {
  departamento?: string;
  seccional?: string;
  limit?: number;
}): Promise<PadronRecord[]> {
  const sp = new URLSearchParams();
  if (params.departamento) sp.set('departamento', params.departamento);
  if (params.seccional) sp.set('seccional', params.seccional);
  if (params.limit) sp.set('limit', String(params.limit));
  const res = await apiRequest<{ records: PadronRecord[] }>(`/api/padron/eligible?${sp.toString()}`);
  notifyPadronRecordsDiscovered(res.records);
  return res.records;
}

// ---------- Firebase Firestore Writes & Reads ----------
export async function updateSeatParameters(
  params: SeatParameters,
  actor: UserProfile,
  authorizedUids: string[]
): Promise<SeatParameters> {
  const ref = doc(db, 'seat_parameters', 'anr_2027');
  const path = 'seat_parameters/anr_2027';

  const cleanParams: SeatParameters = stripUndefinedDeep({
    id: 'anr_2027',
    deadlineNacional: String(params.deadlineNacional || '2026-12-31').slice(0, 32),
    deadlineAnr: String(params.deadlineAnr || '2026-12-31').slice(0, 32),
    deadlineSeccional: String(params.deadlineSeccional || '2026-12-31').slice(0, 32),
    senadoresTitulares: Math.min(200, Math.max(1, Math.round(Number(params.senadoresTitulares) || 45))),
    senadoresSuplentes: Math.min(200, Math.max(1, Math.round(Number(params.senadoresSuplentes) || 30))),
    juntaGobNacionalTitulares: Math.min(
      200,
      Math.max(1, Math.round(Number(params.juntaGobNacionalTitulares) || 30))
    ),
    juntaGobNacionalSuplentes: Math.min(
      200,
      Math.max(1, Math.round(Number(params.juntaGobNacionalSuplentes) || 30))
    ),
    diputadosByDept: params.diputadosByDept || {},
    juntaDeptByDept: params.juntaDeptByDept || {},
    juntaGobRegionalByDept: params.juntaGobRegionalByDept || {},
    seccionalesConfig: params.seccionalesConfig || {},
    updatedByUid: actor.uid,
  });

  try {
    const existing = await getDoc(ref);
    if (existing.exists()) {
      const { id: _id, ...updateFields } = cleanParams;
      await updateDoc(ref, {
        ...updateFields,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ...cleanParams,
        updatedAt: serverTimestamp(),
      });
    }

    await appendAuditLog(
      actor,
      'UPDATE_SEAT_PARAMETERS',
      'seat_parameters',
      'anr_2027',
      'Actualización de parámetros de escaños y plazos electorales en Firebase.',
      authorizedUids
    );

    return {
      ...cleanParams,
      updatedAt: new Date().toISOString(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function saveCandidature(input: {
  existingCandidature?: Candidature | null;
  moduleType: CandidatureModuleType;
  title: string;
  movementName: string;
  listNumber: string;
  departamento: string;
  seccional: string;
  sublists: CandidatureSublist[];
  totalCandidates?: number;
  requiredCandidates?: number;
  isComplete?: boolean;
  hasObservations?: boolean;
  observationNote?: string;
  changeNote: string;
  actor: UserProfile;
  staffUids: string[];
}): Promise<Candidature> {
  const existing = input.existingCandidature || null;
  const isUpdate = Boolean(existing);
  const candId = existing ? sanitizeDocId(existing.id, 'cand') : makeClientId('cand');
  const path = `candidatures/${candId}`;

  const cleanSublists = stripUndefinedDeep(input.sublists);
  const totalCandidates =
    input.totalCandidates ??
    cleanSublists.reduce((sum, s) => sum + s.candidates.length, 0);
  const requiredCandidates =
    input.requiredCandidates ??
    cleanSublists.reduce((sum, s) => sum + s.requiredSeats, 0);
  const isComplete =
    input.isComplete ??
    (requiredCandidates > 0 &&
      totalCandidates === requiredCandidates &&
      cleanSublists.every((s) => s.candidates.length === s.requiredSeats));

  if (cleanSublists.length === 0 || totalCandidates < 1 || requiredCandidates < 1) {
    throw new Error('La candidatura debe contener al menos un candidato válido.');
  }

  const manualObs = String(input.observationNote || '').trim();
  const buildStatusPayload = (incompleteStatus: 'INCOMPLETA' | 'OBSERVADA') => {
    let reviewStatus: ReviewStatus = 'PENDIENTE';
    let reviewComment = '';
    if (!isComplete) {
      reviewStatus = incompleteStatus;
      const defaultIncomplete = `Candidatura incompleta (${totalCandidates}/${requiredCandidates} cargos cubiertos).`;
      reviewComment = (manualObs || defaultIncomplete).slice(0, 500);
    } else if (input.hasObservations) {
      reviewStatus = 'OBSERVADA';
      reviewComment = (
        manualObs || 'Candidatura con observaciones registradas en la carga.'
      ).slice(0, 500);
    }
    return { reviewStatus, reviewComment };
  };

  const movementName = String(
    input.movementName || 'Colorado Añeteté - Arnoldo Wiens Presidente 2028'
  ).slice(0, 120);
  const title = String(input.title || 'Candidatura').slice(0, 180);
  const listNumber = String(input.listNumber || '1').slice(0, 20);
  const departamento = String(input.departamento || '').slice(0, 60);
  const seccional = String(input.seccional || '').slice(0, 80);
  const changeNote = String(
    input.changeNote || (isUpdate ? 'Actualización de lista' : 'Carga inicial de lista')
  ).slice(0, 300);

  const versionNumber = existing ? existing.versionNumber + 1 : 1;
  const createdByUid = existing ? existing.createdByUid : input.actor.uid;
  const createdByName = existing
    ? existing.createdByName
    : (input.actor.displayName || input.actor.email).slice(0, 120);
  const reviewedByUid = existing ? existing.reviewedByUid || '' : '';
  const authorizedUids = Array.from(
    new Set([...input.staffUids, createdByUid, input.actor.uid])
  )
    .filter(Boolean)
    .slice(0, 50);

  const verId = makeClientId('ver');
  const logId = makeClientId('log');

  const commitWrite = async (incompleteStatus: 'INCOMPLETA' | 'OBSERVADA') => {
    const { reviewStatus, reviewComment } = buildStatusPayload(incompleteStatus);
    const batch = writeBatch(db);
    const candRef = doc(db, 'candidatures', candId);

    if (isUpdate && existing) {
      const updatePayload: Record<string, unknown> = {
        title,
        movementName,
        listNumber,
        departamento,
        seccional,
        sublists: cleanSublists,
        totalCandidates,
        requiredCandidates,
        isComplete,
        reviewStatus,
        reviewComment,
        versionNumber,
        authorizedUids,
        updatedAt: serverTimestamp(),
      };
      if (existing.fiscalizacion) {
        updatePayload.fiscalizacion = stripUndefinedDeep(existing.fiscalizacion);
      }
      batch.update(candRef, updatePayload);
    } else {
      const createPayload: Record<string, unknown> = {
        id: candId,
        moduleType: input.moduleType,
        title,
        movementName,
        listNumber,
        departamento,
        seccional,
        sublists: cleanSublists,
        totalCandidates,
        requiredCandidates,
        isComplete,
        reviewStatus,
        reviewComment,
        reviewedByUid,
        versionNumber,
        createdByUid,
        createdByName,
        authorizedUids,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      batch.set(candRef, createPayload);
    }

    batch.set(doc(db, 'list_versions', verId), {
      id: verId,
      candidatureId: candId,
      moduleType: input.moduleType,
      title,
      versionNumber,
      changeNote,
      snapshotSublists: cleanSublists,
      totalCandidates,
      createdByUid: input.actor.uid,
      createdByName: (input.actor.displayName || input.actor.email).slice(0, 120),
      authorizedUids,
      createdAt: serverTimestamp(),
    });

    batch.set(doc(db, 'audit_logs', logId), {
      id: logId,
      action: isUpdate ? 'UPDATE_CANDIDATURE' : 'CREATE_CANDIDATURE',
      entityType: 'candidature',
      entityId: candId,
      summary: `${isUpdate ? 'Actualización' : 'Carga'} de candidatura "${title}" (Lista ${listNumber}, v${versionNumber}, ${totalCandidates}/${requiredCandidates} cargos, estado ${reviewStatus}).`.slice(
        0,
        400
      ),
      actorUid: input.actor.uid,
      actorName: (input.actor.displayName || input.actor.email).slice(0, 120),
      actorRole: input.actor.role,
      authorizedUids,
      createdAt: serverTimestamp(),
    });

    await batch.commit();

    const nowIso = new Date().toISOString();
    return {
      id: candId,
      moduleType: input.moduleType,
      title,
      movementName,
      listNumber,
      departamento,
      seccional,
      sublists: cleanSublists,
      totalCandidates,
      requiredCandidates,
      isComplete,
      reviewStatus,
      reviewComment,
      reviewedByUid,
      versionNumber,
      fiscalizacion: existing?.fiscalizacion,
      createdByUid,
      createdByName,
      authorizedUids,
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
    } as Candidature;
  };

  try {
    let saved: Candidature;
    try {
      saved = await commitWrite('INCOMPLETA');
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      if (!isComplete && /permission-denied|insufficient permissions/i.test(msg)) {
        saved = await commitWrite('OBSERVADA');
      } else {
        throw firstErr;
      }
    }

    void syncSystemDirectory({ addCandidatureId: candId });
    void sendNotifications(
      authorizedUids,
      isUpdate ? `Candidatura actualizada (v${versionNumber})` : 'Nueva candidatura registrada',
      `${title} — Lista ${listNumber} (${!isComplete ? 'INCOMPLETA' : saved.reviewStatus}).`,
      'CONFIRMACION'
    );

    return saved;
  } catch (error) {
    handleFirestoreError(error, isUpdate ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

export async function reviewCandidature(
  candidature: Candidature,
  status: ReviewStatus,
  comment: string,
  actor: UserProfile,
  staffUids: string[]
): Promise<void> {
  if (status === 'APROBADA' && !candidature.isComplete) {
    throw new Error(
      `No se puede aprobar una candidatura incompleta (${candidature.totalCandidates}/${candidature.requiredCandidates} cargos).`
    );
  }

  const candId = sanitizeDocId(candidature.id, 'cand');
  const path = `candidatures/${candId}`;
  const cleanComment = String(comment || '').trim().slice(0, 500);
  const authorizedUids = Array.from(
    new Set([...staffUids, candidature.createdByUid, actor.uid])
  )
    .filter(Boolean)
    .slice(0, 50);

  const applyReview = async (targetStatus: ReviewStatus) => {
    await updateDoc(doc(db, 'candidatures', candId), {
      reviewStatus: targetStatus,
      reviewComment: cleanComment,
      reviewedByUid: actor.uid,
      updatedAt: serverTimestamp(),
    });
  };

  try {
    try {
      await applyReview(status);
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      if (status === 'INCOMPLETA' && /permission-denied|insufficient permissions/i.test(msg)) {
        await applyReview('OBSERVADA');
      } else {
        throw firstErr;
      }
    }

    await appendAuditLog(
      actor,
      'REVIEW_CANDIDATURE',
      'candidature',
      candId,
      `Dictamen ${status} sobre "${candidature.title}"${cleanComment ? `: ${cleanComment}` : '.'}`,
      authorizedUids
    );

    void sendNotifications(
      [candidature.createdByUid],
      `Dictamen ${status}: ${candidature.title}`,
      cleanComment || `Estado actualizado a ${status}.`,
      'REVISION'
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteCandidature(
  candidature: Candidature,
  actor: UserProfile,
  staffUids: string[]
): Promise<void> {
  const candId = sanitizeDocId(candidature.id, 'cand');
  const path = `candidatures/${candId}`;
  try {
    const docsSnap = await getDocs(collection(db, 'candidatures', candId, 'documents')).catch(
      () => null
    );
    if (docsSnap && !docsSnap.empty) {
      for (const d of docsSnap.docs) {
        await deleteDoc(doc(db, 'candidatures', candId, 'documents', d.id));
      }
    }

    await deleteDoc(doc(db, 'candidatures', candId));
    void syncSystemDirectory({ removeCandidatureId: candId });
    await appendAuditLog(
      actor,
      'DELETE_CANDIDATURE',
      'candidature',
      candId,
      `Baja/eliminación de candidatura "${candidature.title}" en Firebase.`,
      staffUids
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function uploadCandidatureDocument(input: {
  candidature: Candidature;
  docType: DocumentType;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  dataUrl: string;
  actor: UserProfile;
  staffUids?: string[];
}): Promise<CandidatureDocument> {
  const candId = sanitizeDocId(input.candidature.id, 'cand');
  const docId = makeClientId('doc');
  const path = `candidatures/${candId}/documents/${docId}`;

  if (
    !input.dataUrl ||
    input.dataUrl.length > 700000 ||
    input.sizeBytes < 1 ||
    input.sizeBytes > 700000
  ) {
    throw new Error(
      'El archivo adjunto excede el límite permitido (500 KB / 700 KB codificado).'
    );
  }

  const authorizedUids = Array.from(
    new Set([
      ...(input.candidature.authorizedUids || []),
      ...(input.staffUids || []),
      input.actor.uid,
    ])
  )
    .filter(Boolean)
    .slice(0, 50);

  const fileName = String(input.fileName || 'documento.pdf').slice(0, 160);
  const mimeType = String(input.mimeType || 'application/octet-stream').slice(0, 80);

  try {
    await setDoc(doc(db, 'candidatures', candId, 'documents', docId), {
      id: docId,
      candidatureId: candId,
      docType: input.docType,
      fileName,
      mimeType,
      sizeBytes: Math.round(input.sizeBytes),
      dataUrl: input.dataUrl,
      uploadedByUid: input.actor.uid,
      uploadedByName: (input.actor.displayName || input.actor.email).slice(0, 120),
      authorizedUids,
      createdAt: serverTimestamp(),
    });

    await appendAuditLog(
      input.actor,
      'UPLOAD_DOCUMENT',
      'candidature_document',
      docId,
      `Documento adjunto "${fileName}" (${input.docType}) en candidatura ${candId}.`,
      authorizedUids
    );

    return {
      id: docId,
      candidatureId: candId,
      docType: input.docType,
      fileName,
      mimeType,
      sizeBytes: Math.round(input.sizeBytes),
      dataUrl: input.dataUrl,
      uploadedByUid: input.actor.uid,
      uploadedByName: (input.actor.displayName || input.actor.email).slice(0, 120),
      authorizedUids,
      createdAt: new Date().toISOString(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function fetchCandidatureDocuments(
  candidatureId: string,
  currentUid?: string,
  isBootAdmin?: boolean
): Promise<CandidatureDocument[]> {
  const candId = sanitizeDocId(candidatureId, 'cand');
  const path = `candidatures/${candId}/documents`;
  const uid = currentUid || auth.currentUser?.uid || '';
  const bootAdmin =
    isBootAdmin ?? isBootstrappedAdminEmail(auth.currentUser?.email || '');

  try {
    const colRef = collection(db, 'candidatures', candId, 'documents');
    const q = bootAdmin
      ? colRef
      : query(colRef, where('authorizedUids', 'array-contains', uid));
    const snap = await getDocs(q);
    return sortByCreatedDesc(snap.docs.map((d) => d.data() as CandidatureDocument));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function removeCandidatureDocument(
  candidatureId: string,
  docId: string
): Promise<void> {
  const candId = sanitizeDocId(candidatureId, 'cand');
  const cleanDocId = sanitizeDocId(docId, 'doc');
  const path = `candidatures/${candId}/documents/${cleanDocId}`;
  try {
    await deleteDoc(doc(db, 'candidatures', candId, 'documents', cleanDocId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function fetchAllStaffProfiles(
  directory: SystemDirectory | null,
  currentUser: UserProfile
): Promise<UserProfile[]> {
  const path = 'users';
  try {
    if (isBootstrappedAdminEmail(currentUser.email)) {
      const snap = await getDocs(collection(db, 'users'));
      return snap.docs
        .map((d) => d.data() as UserProfile)
        .sort((a, b) => a.email.localeCompare(b.email, 'es'));
    }
    if (currentUser.role !== 'admin') {
      return [currentUser];
    }
    const dir = directory || (await getSystemDirectory());
    const uids = Array.from(new Set([...(dir?.staffUids || []), currentUser.uid]));
    const snaps = await Promise.all(
      uids.map((uid) => getDoc(doc(db, 'users', uid)).catch(() => null))
    );
    return snaps
      .filter((s): s is NonNullable<typeof s> => Boolean(s && s.exists()))
      .map((s) => s.data() as UserProfile)
      .sort((a, b) => a.email.localeCompare(b.email, 'es'));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function fetchAllUserInvitations(
  directory: SystemDirectory | null,
  currentUser: UserProfile
): Promise<UserInvitation[]> {
  const path = 'user_invitations';
  try {
    if (isBootstrappedAdminEmail(currentUser.email)) {
      const snap = await getDocs(collection(db, 'user_invitations'));
      return snap.docs
        .map((d) => d.data() as UserInvitation)
        .sort((a, b) => a.email.localeCompare(b.email, 'es'));
    }
    if (currentUser.role !== 'admin') return [];
    const dir = directory || (await getSystemDirectory());
    const invIds = dir?.invitationIds || [];
    const snaps = await Promise.all(
      invIds.map((id) => getDoc(doc(db, 'user_invitations', id)).catch(() => null))
    );
    return snaps
      .filter((s): s is NonNullable<typeof s> => Boolean(s && s.exists()))
      .map((s) => s.data() as UserInvitation)
      .sort((a, b) => a.email.localeCompare(b.email, 'es'));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function createOrUpdateUserInvitation(
  input: {
    email: string;
    displayName: string;
    role: UserRole;
    permissions: UserPermissions;
    active: boolean;
  },
  actor: UserProfile,
  staffUids: string[]
): Promise<UserInvitation> {
  const email = input.email.trim().toLowerCase();
  if (!email || !email.includes('@')) {
    throw new Error('Ingrese un correo electrónico válido.');
  }
  const id = normalizeInviteId(email);
  const displayName = (input.displayName.trim() || email).slice(0, 120);
  const role: UserRole =
    input.role === 'admin' || input.role === 'revisor' ? input.role : 'operador';
  const permissions: UserPermissions =
    role === 'admin'
      ? getDefaultPermissionsForRole('admin')
      : {
          alta: Boolean(input.permissions?.alta),
          baja: Boolean(input.permissions?.baja),
          modificacion: Boolean(input.permissions?.modificacion),
        };
  const active = input.active !== false;
  const invRef = doc(db, 'user_invitations', id);
  const path = `user_invitations/${id}`;

  try {
    const existingSnap = await getDoc(invRef);
    if (existingSnap.exists()) {
      await updateDoc(invRef, {
        email,
        displayName,
        role,
        permissions,
        active,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(invRef, {
        id,
        email,
        displayName,
        role,
        permissions,
        active,
        createdByUid: actor.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      void syncSystemDirectory({ addInvitationId: id });
    }

    // Sync existing matching user profile if present
    const profiles = await fetchAllStaffProfiles(null, actor).catch(() => []);
    for (const prof of profiles) {
      if (prof.email.trim().toLowerCase() === email && prof.uid !== actor.uid) {
        await updateDoc(doc(db, 'users', prof.uid), {
          role,
          active,
          permissions,
          displayName,
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      }
    }

    await appendAuditLog(
      actor,
      'UPSERT_USER_INVITATION',
      'user_invitation',
      id,
      `Autorización ${role} (${active ? 'Activo' : 'Suspendido'}) para ${email}.`,
      staffUids
    );

    return {
      id,
      email,
      displayName,
      role,
      permissions,
      active,
      createdByUid: actor.uid,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteUserInvitation(
  invite: UserInvitation,
  actor: UserProfile,
  staffUids: string[]
): Promise<void> {
  const id = sanitizeDocId(invite.id, 'inv');
  const path = `user_invitations/${id}`;
  try {
    await deleteDoc(doc(db, 'user_invitations', id));
    void syncSystemDirectory({ removeInvitationId: id });
    await appendAuditLog(
      actor,
      'DELETE_USER_INVITATION',
      'user_invitation',
      id,
      `Eliminación de autorización ${invite.email || id}.`,
      staffUids
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function updateUserRoleAndStatus(
  targetUser: UserProfile,
  role: UserRole,
  active: boolean,
  actor: UserProfile,
  staffUids: string[],
  permissions?: UserPermissions,
  displayName?: string
): Promise<void> {
  const uid = sanitizeDocId(targetUser.uid, 'usr');
  const path = `users/${uid}`;
  const cleanRole: UserRole =
    role === 'admin' || role === 'revisor' ? role : 'operador';
  const cleanPerms: UserPermissions =
    cleanRole === 'admin'
      ? getDefaultPermissionsForRole('admin')
      : permissions
        ? {
            alta: Boolean(permissions.alta),
            baja: Boolean(permissions.baja),
            modificacion: Boolean(permissions.modificacion),
          }
        : getDefaultPermissionsForRole(cleanRole);

  const patch: Record<string, unknown> = {
    role: cleanRole,
    active,
    permissions: cleanPerms,
    updatedAt: serverTimestamp(),
  };
  if (displayName && displayName.trim()) {
    patch.displayName = displayName.trim().slice(0, 120);
  }

  try {
    await updateDoc(doc(db, 'users', uid), patch);
    await appendAuditLog(
      actor,
      'UPDATE_USER_ROLE',
      'user',
      uid,
      `Rol actualizado a ${cleanRole} (${active ? 'Activo' : 'Suspendido'}) para ${targetUser.email}.`,
      staffUids
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteUserAccount(
  targetUser: UserProfile,
  actor: UserProfile,
  staffUids: string[]
): Promise<void> {
  const uid = sanitizeDocId(targetUser.uid, 'usr');
  if (uid === actor.uid) {
    throw new Error('No puede eliminar su propia cuenta de administrador activa.');
  }
  const path = `users/${uid}`;
  try {
    await deleteDoc(doc(db, 'users', uid));
    void syncSystemDirectory({ removeStaffUid: uid });
    await appendAuditLog(
      actor,
      'DELETE_USER',
      'user',
      uid,
      `Baja de cuenta de usuario ${targetUser.email}.`,
      staffUids
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function markNotificationRead(notif: NotificationItem): Promise<void> {
  const id = sanitizeDocId(notif.id, 'notif');
  const path = `notifications/${id}`;
  try {
    await updateDoc(doc(db, 'notifications', id), {
      read: true,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function fetchAllCandidaturesViaDirectory(
  _directory: SystemDirectory | null
): Promise<Candidature[]> {
  const uid = auth.currentUser?.uid || '';
  const isBootAdmin = isBootstrappedAdminEmail(auth.currentUser?.email || '');
  const q = isBootAdmin
    ? collection(db, 'candidatures')
    : query(collection(db, 'candidatures'), where('authorizedUids', 'array-contains', uid));
  const snap = await getDocs(q);
  return sortCandidaturesDesc(snap.docs.map((d) => d.data() as Candidature));
}

export async function fetchListVersionsByCandidatures(
  currentUid: string,
  isBootAdmin: boolean
): Promise<ListVersion[]> {
  const q = isBootAdmin
    ? collection(db, 'list_versions')
    : query(collection(db, 'list_versions'), where('authorizedUids', 'array-contains', currentUid));
  const snap = await getDocs(q);
  return sortByCreatedDesc(snap.docs.map((d) => d.data() as ListVersion)).slice(0, 300);
}

export async function fetchAuditLogs(
  currentUid: string,
  isBootAdmin: boolean
): Promise<AuditLog[]> {
  const q = isBootAdmin
    ? collection(db, 'audit_logs')
    : query(collection(db, 'audit_logs'), where('authorizedUids', 'array-contains', currentUid));
  const snap = await getDocs(q);
  return sortByCreatedDesc(snap.docs.map((d) => d.data() as AuditLog)).slice(0, 300);
}

export type FiscalizacionBooleanKey =
  | 'pagoAportePartidario'
  | 'fotocopiaCedula'
  | 'fotoCarnet3x4'
  | 'aceptacionesTriplicado'
  | 'autenticacionAceptaciones';

export interface TribunalDocRequirement {
  key: FiscalizacionBooleanKey;
  docType: DocumentType;
  label: string;
  description: string;
  onlyUnipersonal: boolean;
}

export const TRIBUNAL_DOC_REQUIREMENTS: TribunalDocRequirement[] = [
  {
    key: 'pagoAportePartidario',
    docType: 'PAGO_APORTE_PARTIDARIO',
    label: 'Pago de Aporte Partidario',
    description: 'Comprobante oficial de pago de aporte partidario ante la tesorería ANR.',
    onlyUnipersonal: false,
  },
  {
    key: 'fotocopiaCedula',
    docType: 'CEDULA_IDENTIDAD',
    label: 'Fotocopia de Cédula',
    description: 'Fotocopia legible de Cédula de Identidad Civil vigente de los postulantes.',
    onlyUnipersonal: false,
  },
  {
    key: 'fotoCarnet3x4',
    docType: 'FOTO_CARNET_3X4',
    label: 'Foto tipo carnet 3x4 (Candidaturas Unipersonales)',
    description:
      'Fotografía tipo carnet 3x4 cm obligatoria para candidaturas unipersonales (Presidente/Vice, Gobernador, Presidente ANR, Presidente de Seccional).',
    onlyUnipersonal: true,
  },
  {
    key: 'aceptacionesTriplicado',
    docType: 'ACEPTACION_TRIPLICADO',
    label: 'Aceptaciones de Candidaturas en Triplicado',
    description: 'Formularios originales de aceptación de candidatura firmados en triplicado.',
    onlyUnipersonal: false,
  },
  {
    key: 'autenticacionAceptaciones',
    docType: 'AUTENTICACION_ACEPTACION',
    label: 'Autenticación / Certificación de Aceptaciones de Candidaturas',
    description:
      'Certificación o autenticación oficial de firmas de aceptación ante escribano o autoridad partidaria.',
    onlyUnipersonal: false,
  },
];

export interface FiscalizacionItemStatus extends TribunalDocRequirement {
  required: boolean;
  checked: boolean;
  attachedDocs: CandidatureDocument[];
  fulfilled: boolean;
}

export interface FiscalizacionEvaluation {
  hasUnipersonal: boolean;
  checklist: FiscalizacionChecklist;
  items: FiscalizacionItemStatus[];
  requiredCount: number;
  fulfilledCount: number;
  allDocsFulfilled: boolean;
  presentacionCompleta: boolean;
}

export function normalizeFiscalizacionChecklist(
  raw?: FiscalizacionChecklist | null
): FiscalizacionChecklist {
  return {
    pagoAportePartidario: Boolean(raw?.pagoAportePartidario),
    fotocopiaCedula: Boolean(raw?.fotocopiaCedula),
    fotoCarnet3x4: Boolean(raw?.fotoCarnet3x4),
    aceptacionesTriplicado: Boolean(raw?.aceptacionesTriplicado),
    autenticacionAceptaciones: Boolean(raw?.autenticacionAceptaciones),
    observaciones: raw?.observaciones || '',
    fiscalizadoPorUid: raw?.fiscalizadoPorUid || '',
    fiscalizadoPorName: raw?.fiscalizadoPorName || '',
    updatedAtIso: raw?.updatedAtIso || '',
  };
}

export function evaluateFiscalizacion(
  candidature: Candidature,
  docs: CandidatureDocument[] = [],
  overrideChecklist?: FiscalizacionChecklist
): FiscalizacionEvaluation {
  const hasUnipersonal = candidature.sublists.some((s) => s.tipo === 'UNIPERSONAL');
  const checklist = normalizeFiscalizacionChecklist(
    overrideChecklist || candidature.fiscalizacion
  );

  const items: FiscalizacionItemStatus[] = TRIBUNAL_DOC_REQUIREMENTS.map((req) => {
    const required = !req.onlyUnipersonal || hasUnipersonal;
    const checked = Boolean(checklist[req.key]);
    const attachedDocs = docs.filter((d) => d.docType === req.docType);
    const fulfilled = checked || attachedDocs.length > 0;
    return {
      ...req,
      required,
      checked,
      attachedDocs,
      fulfilled,
    };
  });

  const requiredItems = items.filter((i) => i.required);
  const fulfilledCount = requiredItems.filter((i) => i.fulfilled).length;
  const requiredCount = requiredItems.length;
  const allDocsFulfilled = requiredItems.every((i) => i.fulfilled);
  const presentacionCompleta = candidature.isComplete && allDocsFulfilled;

  return {
    hasUnipersonal,
    checklist,
    items,
    requiredCount,
    fulfilledCount,
    allDocsFulfilled,
    presentacionCompleta,
  };
}

export async function saveCandidatureFiscalizacion(
  candidature: Candidature,
  checklistInput: FiscalizacionChecklist,
  actor: UserProfile,
  staffUids: string[]
): Promise<FiscalizacionChecklist> {
  const candId = sanitizeDocId(candidature.id, 'cand');
  const path = `candidatures/${candId}`;
  const nowIso = new Date().toISOString();
  const checklist: FiscalizacionChecklist = {
    pagoAportePartidario: Boolean(checklistInput.pagoAportePartidario),
    fotocopiaCedula: Boolean(checklistInput.fotocopiaCedula),
    fotoCarnet3x4: Boolean(checklistInput.fotoCarnet3x4),
    aceptacionesTriplicado: Boolean(checklistInput.aceptacionesTriplicado),
    autenticacionAceptaciones: Boolean(checklistInput.autenticacionAceptaciones),
    observaciones: String(checklistInput.observaciones || '').trim().slice(0, 400),
    fiscalizadoPorUid: actor.uid,
    fiscalizadoPorName: (actor.displayName || actor.email).slice(0, 120),
    updatedAtIso: nowIso,
  };

  try {
    await updateDoc(doc(db, 'candidatures', candId), {
      fiscalizacion: checklist,
      updatedAt: serverTimestamp(),
    });
    await appendAuditLog(
      actor,
      'UPDATE_FISCALIZACION',
      'candidature',
      candId,
      `Actualización de fiscalización documental para "${candidature.title}".`,
      staffUids
    );
    return checklist;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}
