import { deleteApp, getApps, initializeApp } from 'firebase/app';
import {
  browserPopupRedirectResolver,
  GoogleAuthProvider,
  initializeAuth,
  inMemoryPersistence,
  signInWithPopup,
  signOut,
} from 'firebase/auth';
import {
  collection,
  doc,
  Firestore,
  getDoc,
  getDocs,
  getFirestore,
} from 'firebase/firestore';
import { auth } from '../lib/firebase';
import {
  Candidature,
  CandidatureDocument,
  ListVersion,
  PadronRecord,
  SeatParameters,
  UserInvitation,
  UserProfile,
} from '../types/electoral';
import {
  PadronCatalogDoc,
  PadronProgressInfo,
} from './firestoreService';

export interface ParsedSourceFirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId: string;
  measurementId?: string;
  firestoreDatabaseId?: string;
}

export interface SicceDatabaseBackup {
  schemaVersion: 1;
  exportedAt: string;
  sourceProjectId: string;
  sourceDatabaseId: string;
  seatParams: Omit<SeatParameters, 'updatedAt'> | null;
  padronRecords: Omit<PadronRecord, 'createdByUid' | 'createdAt'>[];
  candidatures: Array<
    Omit<Candidature, 'createdAt' | 'updatedAt'> & {
      documents?: Array<Omit<CandidatureDocument, 'createdAt'>>;
    }
  >;
  listVersions: Array<Omit<ListVersion, 'createdAt'>>;
  userInvitations: Array<Omit<UserInvitation, 'createdAt' | 'updatedAt'>>;
}

export interface MigrationSummary {
  padronCount: number;
  candidaturesCount: number;
  documentsCount: number;
  versionsCount: number;
  invitationsCount: number;
  hasSeatParams: boolean;
}

const SOURCE_APP_NAME = 'sicce-migration-source';

export function parseSourceFirebaseConfig(
  rawInput: string,
  overrideDatabaseId?: string
): ParsedSourceFirebaseConfig {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('Pegue el bloque firebaseConfig (JSON o código JS) del proyecto origen.');
  }

  let parsedObj: Record<string, unknown> | null = null;
  try {
    parsedObj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    const keys = [
      'apiKey',
      'authDomain',
      'projectId',
      'storageBucket',
      'messagingSenderId',
      'appId',
      'measurementId',
      'firestoreDatabaseId',
    ];
    const extracted: Record<string, string> = {};
    for (const k of keys) {
      const regex = new RegExp(`["']?${k}["']?\\s*:\\s*["']([^"']*)["']`);
      const match = trimmed.match(regex);
      if (match && match[1] !== undefined) {
        extracted[k] = match[1].trim();
      }
    }
    if (Object.keys(extracted).length > 0) {
      parsedObj = extracted;
    }
  }

  if (!parsedObj || typeof parsedObj !== 'object') {
    throw new Error('No se pudo interpretar el bloque firebaseConfig. Verifique el formato.');
  }

  const apiKey = String(parsedObj.apiKey || '').trim();
  const authDomain = String(parsedObj.authDomain || '').trim();
  const projectId = String(parsedObj.projectId || '').trim();
  const appId = String(parsedObj.appId || '').trim();
  const dbIdRaw =
    (overrideDatabaseId || '').trim() ||
    String(parsedObj.firestoreDatabaseId || '').trim() ||
    '(default)';

  if (!apiKey || !authDomain || !projectId || !appId) {
    throw new Error(
      'Faltan campos obligatorios en firebaseConfig (apiKey, authDomain, projectId o appId).'
    );
  }

  return {
    apiKey,
    authDomain,
    projectId,
    storageBucket: String(parsedObj.storageBucket || '').trim() || undefined,
    messagingSenderId: String(parsedObj.messagingSenderId || '').trim() || undefined,
    appId,
    measurementId: String(parsedObj.measurementId || '').trim() || undefined,
    firestoreDatabaseId: dbIdRaw,
  };
}

function sanitizePadronList(rawRecords: unknown[]): Omit<PadronRecord, 'createdByUid' | 'createdAt'>[] {
  const out: Omit<PadronRecord, 'createdByUid' | 'createdAt'>[] = [];
  for (const item of rawRecords) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.numero_ced !== 'string' || !r.numero_ced.trim()) continue;
    out.push({
      cod_dpto: String(r.cod_dpto || '00'),
      desc_dep: String(r.desc_dep || 'Capital'),
      cod_dist: String(r.cod_dist || '001'),
      desc_dis: String(r.desc_dis || 'Asunción'),
      codigo_sec: String(r.codigo_sec || '1'),
      numero_ced: String(r.numero_ced).trim(),
      apellido: String(r.apellido || 'Sin Apellido'),
      nombre: String(r.nombre || 'Sin Nombre'),
      fecha_naci: String(r.fecha_naci || '1980-01-01'),
      fecha_afil: String(r.fecha_afil || '2012-09-11'),
    });
  }
  return out;
}

async function readBackupFromFirestore(
  targetDb: Firestore,
  projectId: string,
  databaseId: string,
  onProgress?: (info: PadronProgressInfo) => void
): Promise<SicceDatabaseBackup> {
  onProgress?.({ phase: 'Leyendo parámetros electorales', completed: 1, total: 6 });

  let seatParams: Omit<SeatParameters, 'updatedAt'> | null = null;
  const seatSnap = await getDoc(doc(targetDb, 'seat_parameters', 'anr_2027'));
  if (seatSnap.exists()) {
    const raw = seatSnap.data() as Record<string, unknown>;
    const { updatedAt: _u, ...rest } = raw;
    seatParams = rest as Omit<SeatParameters, 'updatedAt'>;
  }

  onProgress?.({ phase: 'Leyendo base PadronANR', completed: 2, total: 6 });
  let padronRecords: Omit<PadronRecord, 'createdByUid' | 'createdAt'>[] = [];
  const catSnap = await getDoc(doc(targetDb, 'padron_catalog', 'index_v1'));
  if (catSnap.exists()) {
    const manifest = catSnap.data() as PadronCatalogDoc;
    if (Array.isArray(manifest.records)) {
      padronRecords.push(...sanitizePadronList(manifest.records));
    }
    const shardIds = Array.isArray(manifest.shardIds)
      ? manifest.shardIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    for (let i = 0; i < shardIds.length; i += 10) {
      const chunk = shardIds.slice(i, i + 10);
      const snaps = await Promise.all(
        chunk.map((sid) => getDoc(doc(targetDb, 'padron_catalog', sid)))
      );
      for (const s of snaps) {
        if (s.exists()) {
          const sData = s.data() as PadronCatalogDoc;
          if (Array.isArray(sData.records)) {
            padronRecords.push(...sanitizePadronList(sData.records));
          }
        }
      }
    }
  }
  if (padronRecords.length === 0) {
    try {
      const rawPadronSnap = await getDocs(collection(targetDb, 'padron_anr'));
      padronRecords = sanitizePadronList(rawPadronSnap.docs.map((d) => d.data()));
    } catch {
      // Ignore restricted padron_anr list
    }
  }

  onProgress?.({ phase: 'Leyendo candidaturas y documentos', completed: 3, total: 6 });
  const candSnap = await getDocs(collection(targetDb, 'candidatures'));
  const candidatures: SicceDatabaseBackup['candidatures'] = [];
  for (const d of candSnap.docs) {
    const raw = d.data() as Record<string, unknown>;
    const { createdAt: _c, updatedAt: _u, ...candRest } = raw;
    let documents: Array<Omit<CandidatureDocument, 'createdAt'>> = [];
    try {
      const docsSnap = await getDocs(collection(targetDb, 'candidatures', d.id, 'documents'));
      documents = docsSnap.docs.map((docItem) => {
        const rawDoc = docItem.data() as Record<string, unknown>;
        const { createdAt: _dc, ...docRest } = rawDoc;
        return docRest as Omit<CandidatureDocument, 'createdAt'>;
      });
    } catch {
      documents = [];
    }
    candidatures.push({
      ...(candRest as Omit<Candidature, 'createdAt' | 'updatedAt'>),
      documents,
    });
  }

  onProgress?.({ phase: 'Leyendo historial de versiones', completed: 4, total: 6 });
  let listVersions: Array<Omit<ListVersion, 'createdAt'>> = [];
  try {
    const verSnap = await getDocs(collection(targetDb, 'list_versions'));
    listVersions = verSnap.docs.map((d) => {
      const raw = d.data() as Record<string, unknown>;
      const { createdAt: _c, ...rest } = raw;
      return rest as Omit<ListVersion, 'createdAt'>;
    });
  } catch {
    listVersions = [];
  }

  onProgress?.({ phase: 'Leyendo usuarios pre-autorizados', completed: 5, total: 6 });
  let userInvitations: Array<Omit<UserInvitation, 'createdAt' | 'updatedAt'>> = [];
  try {
    const invSnap = await getDocs(collection(targetDb, 'user_invitations'));
    userInvitations = invSnap.docs.map((d) => {
      const raw = d.data() as Record<string, unknown>;
      const { createdAt: _c, updatedAt: _u, ...rest } = raw;
      return rest as Omit<UserInvitation, 'createdAt' | 'updatedAt'>;
    });
  } catch {
    userInvitations = [];
  }

  onProgress?.({ phase: 'Respaldo preparado', completed: 6, total: 6 });
  return {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    sourceProjectId: projectId,
    sourceDatabaseId: databaseId,
    seatParams,
    padronRecords,
    candidatures,
    listVersions,
    userInvitations,
  };
}

export async function exportCurrentDatabaseBackup(
  _projectId: string,
  _databaseId: string,
  onProgress?: (info: PadronProgressInfo) => void
): Promise<SicceDatabaseBackup> {
  onProgress?.({ phase: 'Exportando base de datos Turso', completed: 1, total: 2 });
  const token = auth.currentUser ? await auth.currentUser.getIdToken() : '';
  const resp = await fetch('/api/migration/backup', {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!resp.ok) {
    const err = (await resp.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || 'No se pudo exportar respaldo desde Turso.');
  }
  const data = (await resp.json()) as SicceDatabaseBackup;
  onProgress?.({ phase: 'Respaldo listo', completed: 2, total: 2 });
  return data;
}

export async function connectAndReadSourceFirebase(
  config: ParsedSourceFirebaseConfig,
  onProgress?: (info: PadronProgressInfo) => void
): Promise<{ backup: SicceDatabaseBackup; signedInEmail: string }> {
  const existing = getApps().find((a) => a.name === SOURCE_APP_NAME);
  if (existing) {
    await deleteApp(existing);
  }

  const sourceApp = initializeApp(
    {
      apiKey: config.apiKey,
      authDomain: config.authDomain,
      projectId: config.projectId,
      storageBucket: config.storageBucket,
      messagingSenderId: config.messagingSenderId,
      appId: config.appId,
      measurementId: config.measurementId,
    },
    SOURCE_APP_NAME
  );

  try {
    const sourceAuth = initializeAuth(sourceApp, {
      persistence: inMemoryPersistence,
      popupRedirectResolver: browserPopupRedirectResolver,
    });
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    const cred = await signInWithPopup(sourceAuth, provider);
    const signedInEmail = cred.user.email || '';

    const sourceDb =
      config.firestoreDatabaseId && config.firestoreDatabaseId !== '(default)'
        ? getFirestore(sourceApp, config.firestoreDatabaseId)
        : getFirestore(sourceApp);

    const backup = await readBackupFromFirestore(
      sourceDb,
      config.projectId,
      config.firestoreDatabaseId || '(default)',
      onProgress
    );

    await signOut(sourceAuth).catch(() => {});
    return { backup, signedInEmail };
  } finally {
    await deleteApp(sourceApp).catch(() => {});
  }
}

export async function importBackupToCurrentDatabase(
  backup: SicceDatabaseBackup,
  _actor: UserProfile,
  _authorizedUids: string[],
  _currentCatalog: PadronRecord[],
  onProgress?: (info: PadronProgressInfo) => void
): Promise<MigrationSummary> {
  onProgress?.({ phase: 'Importando datos a Turso', completed: 1, total: 2 });
  const token = auth.currentUser ? await auth.currentUser.getIdToken() : '';
  const resp = await fetch('/api/migration/import', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(backup),
  });
  if (!resp.ok) {
    const err = (await resp.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || 'No se pudo importar el respaldo en Turso.');
  }
  const summary = (await resp.json()) as MigrationSummary;
  onProgress?.({ phase: 'Importación completada', completed: 2, total: 2 });
  return summary;
}
