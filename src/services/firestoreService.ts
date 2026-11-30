import { User } from 'firebase/auth';
import { createDefaultSeatParameters } from '../data/paraguayElectoralData';
import { auth } from '../lib/firebase';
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

async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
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

export async function ensureUserProfile(_firebaseUser: User): Promise<UserProfile> {
  const res = await apiRequest<{ user: UserProfile }>('/api/auth/session', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  return res.user;
}

export async function fetchBootstrapData(): Promise<BootstrapPayload> {
  return apiRequest<BootstrapPayload>('/api/bootstrap');
}

export async function getSystemDirectory(): Promise<SystemDirectory | null> {
  return null;
}

export async function seedInitialDataIfNeeded(actor: UserProfile): Promise<{
  seatParams: SeatParameters | null;
  padronRecords: PadronRecord[];
  padronStats: PadronStats;
}> {
  const boot = await fetchBootstrapData();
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

export async function updateSeatParameters(
  params: SeatParameters,
  _actor: UserProfile,
  _authorizedUids: string[]
): Promise<SeatParameters> {
  const res = await apiRequest<{ seatParams: SeatParameters }>('/api/seat-parameters', {
    method: 'PUT',
    body: JSON.stringify({ seatParams: params }),
  });
  return res.seatParams;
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
  const totalCandidates =
    input.totalCandidates ??
    input.sublists.reduce((sum, s) => sum + s.candidates.length, 0);
  const requiredCandidates =
    input.requiredCandidates ??
    input.sublists.reduce((sum, s) => sum + s.requiredSeats, 0);
  const isComplete =
    input.isComplete ??
    (requiredCandidates > 0 &&
      totalCandidates === requiredCandidates &&
      input.sublists.every((s) => s.candidates.length === s.requiredSeats));

  const res = await apiRequest<{ candidature: Candidature }>('/api/candidatures', {
    method: 'POST',
    body: JSON.stringify({
      existingId: input.existingCandidature?.id || null,
      moduleType: input.moduleType,
      title: input.title,
      movementName: input.movementName,
      listNumber: input.listNumber,
      departamento: input.departamento,
      seccional: input.seccional,
      sublists: input.sublists,
      totalCandidates,
      requiredCandidates,
      isComplete,
      hasObservations: Boolean(input.hasObservations),
      observationNote: input.observationNote || '',
      changeNote: input.changeNote,
    }),
  });
  return res.candidature;
}

export async function reviewCandidature(
  candidature: Candidature,
  status: ReviewStatus,
  comment: string,
  _actor: UserProfile,
  _staffUids: string[]
): Promise<void> {
  await apiRequest(`/api/candidatures/${encodeURIComponent(candidature.id)}/review`, {
    method: 'POST',
    body: JSON.stringify({ status, comment }),
  });
}

export async function deleteCandidature(
  candidature: Candidature,
  _actor: UserProfile,
  _staffUids: string[]
): Promise<void> {
  await apiRequest(`/api/candidatures/${encodeURIComponent(candidature.id)}`, {
    method: 'DELETE',
  });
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
  const res = await apiRequest<{ document: CandidatureDocument }>(
    `/api/candidatures/${encodeURIComponent(input.candidature.id)}/documents`,
    {
      method: 'POST',
      body: JSON.stringify({
        docType: input.docType,
        fileName: input.fileName,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        dataUrl: input.dataUrl,
      }),
    }
  );
  return res.document;
}

export async function fetchCandidatureDocuments(
  candidatureId: string,
  _currentUid?: string,
  _isBootAdmin?: boolean
): Promise<CandidatureDocument[]> {
  const res = await apiRequest<{ documents: CandidatureDocument[] }>(
    `/api/candidatures/${encodeURIComponent(candidatureId)}/documents`
  );
  return res.documents;
}

export async function removeCandidatureDocument(
  candidatureId: string,
  docId: string
): Promise<void> {
  await apiRequest(
    `/api/candidatures/${encodeURIComponent(candidatureId)}/documents/${encodeURIComponent(docId)}`,
    { method: 'DELETE' }
  );
}

export async function fetchAllStaffProfiles(
  _directory: SystemDirectory | null,
  _currentUser: UserProfile
): Promise<UserProfile[]> {
  const res = await apiRequest<{ users: UserProfile[] }>('/api/users');
  return res.users;
}

export async function fetchAllUserInvitations(
  _directory: SystemDirectory | null,
  _currentUser: UserProfile
): Promise<UserInvitation[]> {
  const res = await apiRequest<{ invitations: UserInvitation[] }>('/api/users');
  return res.invitations;
}

export async function createOrUpdateUserInvitation(
  input: {
    email: string;
    displayName: string;
    role: UserRole;
    permissions: UserPermissions;
    active: boolean;
  },
  _actor: UserProfile,
  _staffUids: string[]
): Promise<UserInvitation> {
  const res = await apiRequest<{ invitation: UserInvitation }>('/api/users/invitations', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.invitation;
}

export async function deleteUserInvitation(
  invite: UserInvitation,
  _actor: UserProfile,
  _staffUids: string[]
): Promise<void> {
  await apiRequest(`/api/users/invitations/${encodeURIComponent(invite.id)}`, {
    method: 'DELETE',
  });
}

export async function updateUserRoleAndStatus(
  targetUser: UserProfile,
  role: UserRole,
  active: boolean,
  _actor: UserProfile,
  _staffUids: string[],
  permissions?: UserPermissions,
  displayName?: string
): Promise<void> {
  await apiRequest(`/api/users/${encodeURIComponent(targetUser.uid)}`, {
    method: 'PUT',
    body: JSON.stringify({
      role,
      active,
      permissions: permissions || getDefaultPermissionsForRole(role),
      displayName,
    }),
  });
}

export async function deleteUserAccount(
  targetUser: UserProfile,
  _actor: UserProfile,
  _staffUids: string[]
): Promise<void> {
  await apiRequest(`/api/users/${encodeURIComponent(targetUser.uid)}`, {
    method: 'DELETE',
  });
}

export async function markNotificationRead(notif: NotificationItem): Promise<void> {
  await apiRequest(`/api/notifications/${encodeURIComponent(notif.id)}/read`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function fetchAllCandidaturesViaDirectory(
  _directory: SystemDirectory | null
): Promise<Candidature[]> {
  const boot = await fetchBootstrapData();
  return boot.candidatures;
}

export async function fetchListVersionsByCandidatures(
  _currentUid: string,
  _isBootAdmin: boolean
): Promise<ListVersion[]> {
  const boot = await fetchBootstrapData();
  return boot.listVersions;
}

export async function fetchAuditLogs(
  _currentUid: string,
  _isBootAdmin: boolean
): Promise<AuditLog[]> {
  const boot = await fetchBootstrapData();
  return boot.auditLogs;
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
  _actor: UserProfile,
  _staffUids: string[]
): Promise<FiscalizacionChecklist> {
  const res = await apiRequest<{ fiscalizacion: FiscalizacionChecklist }>(
    `/api/candidatures/${encodeURIComponent(candidature.id)}/fiscalizacion`,
    {
      method: 'POST',
      body: JSON.stringify(checklistInput),
    }
  );
  return res.fiscalizacion;
}
