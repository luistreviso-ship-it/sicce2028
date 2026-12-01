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
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  Candidature,
  CandidatureDocument,
  getDefaultPermissionsForRole,
  ListVersion,
  PadronRecord,
  SeatParameters,
  UserInvitation,
  UserProfile,
  UserRole,
} from '../types/electoral';
import {
  getSystemDirectory,
  normalizeInviteId,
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

function sanitizeDocId(raw: string, fallbackPrefix: string): string {
  const clean = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 120);
  if (clean) return clean;
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Math.random().toString(36).slice(2, 10);
  return `${fallbackPrefix}_${Date.now()}_${rand}`;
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

function sanitizePadronList(
  rawRecords: unknown[]
): Omit<PadronRecord, 'createdByUid' | 'createdAt'>[] {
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
  onProgress?: (info: PadronProgressInfo) => void,
  includeLegacyPadronCatalog = true
): Promise<SicceDatabaseBackup> {
  onProgress?.({ phase: 'Leyendo parámetros electorales en Firebase', completed: 1, total: 6 });

  let seatParams: Omit<SeatParameters, 'updatedAt'> | null = null;
  const seatSnap = await getDoc(doc(targetDb, 'seat_parameters', 'anr_2027'));
  if (seatSnap.exists()) {
    const raw = seatSnap.data() as Record<string, unknown>;
    const { updatedAt: _u, ...rest } = raw;
    seatParams = rest as Omit<SeatParameters, 'updatedAt'>;
  }

  let padronRecords: Omit<PadronRecord, 'createdByUid' | 'createdAt'>[] = [];
  if (includeLegacyPadronCatalog) {
    onProgress?.({ phase: 'Verificando catálogo PadronANR de respaldo', completed: 2, total: 6 });
    try {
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
        const rawPadronSnap = await getDocs(collection(targetDb, 'padron_anr'));
        padronRecords = sanitizePadronList(rawPadronSnap.docs.map((d) => d.data()));
      }
    } catch {
      padronRecords = [];
    }
  } else {
    onProgress?.({ phase: 'Padrón 2026 activo en Turso (solo lectura)', completed: 2, total: 6 });
  }

  onProgress?.({ phase: 'Leyendo candidaturas y documentos en Firebase', completed: 3, total: 6 });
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

  onProgress?.({ phase: 'Leyendo historial de versiones en Firebase', completed: 4, total: 6 });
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

  onProgress?.({ phase: 'Leyendo usuarios pre-autorizados en Firebase', completed: 5, total: 6 });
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

  onProgress?.({ phase: 'Respaldo Firebase preparado', completed: 6, total: 6 });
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
  projectId: string,
  databaseId: string,
  onProgress?: (info: PadronProgressInfo) => void
): Promise<SicceDatabaseBackup> {
  try {
    return await readBackupFromFirestore(db, projectId, databaseId, onProgress, false);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'candidatures');
  }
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
      onProgress,
      true
    );

    await signOut(sourceAuth).catch(() => {});
    return { backup, signedInEmail };
  } finally {
    await deleteApp(sourceApp).catch(() => {});
  }
}

export async function importBackupToCurrentDatabase(
  backup: SicceDatabaseBackup,
  actor: UserProfile,
  authorizedUids: string[],
  _currentCatalog: PadronRecord[],
  onProgress?: (info: PadronProgressInfo) => void
): Promise<MigrationSummary> {
  if (actor.role !== 'admin') {
    throw new Error('Solo un Administrador puede importar respaldos hacia Firebase Firestore.');
  }

  const totalSteps = 5;
  const authList = Array.from(new Set([...authorizedUids, actor.uid])).filter(Boolean).slice(0, 50);

  // 1. Seat parameters
  onProgress?.({ phase: 'Escribiendo parámetros de escaños en Firebase', completed: 1, total: totalSteps });
  let hasSeatParams = false;
  if (backup.seatParams && typeof backup.seatParams === 'object') {
    try {
      const sp = backup.seatParams;
      const seatPayload = stripUndefinedDeep({
        id: 'anr_2027',
        deadlineNacional: String(sp.deadlineNacional || '2026-06-15'),
        deadlineAnr: String(sp.deadlineAnr || '2026-06-15'),
        deadlineSeccional: String(sp.deadlineSeccional || '2026-06-15'),
        senadoresTitulares: Number(sp.senadoresTitulares || 45),
        senadoresSuplentes: Number(sp.senadoresSuplentes || 30),
        juntaGobNacionalTitulares: Number(sp.juntaGobNacionalTitulares || 30),
        juntaGobNacionalSuplentes: Number(sp.juntaGobNacionalSuplentes || 30),
        diputadosByDept: sp.diputadosByDept || {},
        juntaDeptByDept: sp.juntaDeptByDept || {},
        juntaGobRegionalByDept: sp.juntaGobRegionalByDept || {},
        seccionalesConfig: sp.seccionalesConfig || {},
        updatedByUid: actor.uid,
        updatedAt: serverTimestamp(),
      });
      await setDoc(doc(db, 'seat_parameters', 'anr_2027'), seatPayload);
      hasSeatParams = true;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'seat_parameters/anr_2027');
    }
  }

  // 2. User invitations
  onProgress?.({ phase: 'Importando usuarios pre-autorizados en Firebase', completed: 2, total: totalSteps });
  let invitationsCount = 0;
  const dir = await getSystemDirectory();
  const invIds = new Set<string>(dir?.invitationIds || []);

  for (const rawInv of Array.isArray(backup.userInvitations) ? backup.userInvitations : []) {
    if (!rawInv || typeof rawInv !== 'object') continue;
    const email = String(rawInv.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) continue;
    const inviteId = normalizeInviteId(email);
    const roleRaw = String(rawInv.role || 'operador');
    const role: UserRole =
      roleRaw === 'admin' || roleRaw === 'revisor' ? roleRaw : 'operador';
    const perms = rawInv.permissions
      ? {
          alta: Boolean(rawInv.permissions.alta),
          baja: Boolean(rawInv.permissions.baja),
          modificacion: Boolean(rawInv.permissions.modificacion),
        }
      : getDefaultPermissionsForRole(role);

    try {
      const ref = doc(db, 'user_invitations', inviteId);
      const existingSnap = await getDoc(ref);
      if (existingSnap.exists()) {
        await updateDoc(ref, {
          email,
          displayName: String(rawInv.displayName || email).slice(0, 120),
          role,
          permissions: perms,
          active: rawInv.active !== false,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(ref, {
          id: inviteId,
          email,
          displayName: String(rawInv.displayName || email).slice(0, 120),
          role,
          permissions: perms,
          active: rawInv.active !== false,
          createdByUid: actor.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      invIds.add(inviteId);
      invitationsCount++;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `user_invitations/${inviteId}`);
    }
  }

  // 3. Candidatures and documents
  onProgress?.({ phase: 'Importando candidaturas y documentos en Firebase', completed: 3, total: totalSteps });
  let candidaturesCount = 0;
  let documentsCount = 0;
  const candIds = new Set<string>(dir?.candidatureIds || []);

  for (const rawCand of Array.isArray(backup.candidatures) ? backup.candidatures : []) {
    if (!rawCand || typeof rawCand !== 'object') continue;
    const cid = sanitizeDocId(String(rawCand.id || ''), 'cand');
    const sublists = Array.isArray(rawCand.sublists) ? rawCand.sublists : [];
    if (sublists.length === 0) continue;

    const totalCandidates = Math.max(1, Number(rawCand.totalCandidates || 1));
    const requiredCandidates = Math.max(1, Number(rawCand.requiredCandidates || totalCandidates));
    const isComplete = Boolean(rawCand.isComplete) && totalCandidates === requiredCandidates;

    const buildCandFields = (incompleteStatus: 'INCOMPLETA' | 'OBSERVADA') => {
      let reviewStatus: 'PENDIENTE' | 'INCOMPLETA' | 'OBSERVADA' | 'APROBADA' = 'PENDIENTE';
      let reviewComment = String(rawCand.reviewComment || '').slice(0, 500);
      if (!isComplete) {
        reviewStatus = incompleteStatus;
        if (reviewComment.trim().length < 3) {
          reviewComment = `Candidatura incompleta (${totalCandidates}/${requiredCandidates} cargos cubiertos).`;
        }
      } else if (
        rawCand.reviewStatus === 'APROBADA' ||
        rawCand.reviewStatus === 'OBSERVADA' ||
        rawCand.reviewStatus === 'PENDIENTE'
      ) {
        reviewStatus = rawCand.reviewStatus;
        if (reviewStatus === 'OBSERVADA' && reviewComment.trim().length < 3) {
          reviewComment = 'Candidatura con observaciones migradas.';
        }
      }

      return stripUndefinedDeep({
        title: String(rawCand.title || 'Candidatura').slice(0, 180),
        movementName: String(
          rawCand.movementName || 'Colorado Añeteté - Arnoldo Wiens Presidente 2028'
        ).slice(0, 120),
        listNumber: String(rawCand.listNumber || '1').slice(0, 20),
        departamento: String(rawCand.departamento || '').slice(0, 60),
        seccional: String(rawCand.seccional || '').slice(0, 80),
        sublists,
        totalCandidates,
        requiredCandidates,
        isComplete,
        reviewStatus,
        reviewComment,
        reviewedByUid: String(rawCand.reviewedByUid || '').slice(0, 128),
        versionNumber: Math.max(1, Number(rawCand.versionNumber || 1)),
        ...(rawCand.fiscalizacion ? { fiscalizacion: rawCand.fiscalizacion } : {}),
        authorizedUids: authList,
      });
    };

    const candRef = doc(db, 'candidatures', cid);
    const existingCand = await getDoc(candRef);

    const writeCand = async (incompleteStatus: 'INCOMPLETA' | 'OBSERVADA') => {
      const fields = buildCandFields(incompleteStatus);
      if (existingCand.exists()) {
        await updateDoc(candRef, {
          ...fields,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(candRef, {
          id: cid,
          moduleType: rawCand.moduleType || 'NACIONAL_PRESIDENCIA',
          ...fields,
          reviewedByUid: '',
          versionNumber: 1,
          createdByUid: actor.uid,
          createdByName: String(rawCand.createdByName || actor.displayName).slice(0, 120),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    };

    try {
      try {
        await writeCand('INCOMPLETA');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!isComplete && /permission-denied|insufficient permissions/i.test(msg)) {
          await writeCand('OBSERVADA');
        } else {
          throw err;
        }
      }
      candIds.add(cid);
      candidaturesCount++;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `candidatures/${cid}`);
    }

    const docs = Array.isArray(rawCand.documents) ? rawCand.documents : [];
    for (const rawDoc of docs) {
      if (!rawDoc || typeof rawDoc !== 'object') continue;
      const did = sanitizeDocId(String(rawDoc.id || ''), 'doc');
      const dataUrl = String(rawDoc.dataUrl || '');
      if (dataUrl.length < 10 || dataUrl.length > 700000) continue;
      const docRef = doc(db, 'candidatures', cid, 'documents', did);
      const existingDoc = await getDoc(docRef);
      if (existingDoc.exists()) continue; // documents subcollection disallows updates

      try {
        await setDoc(docRef, {
          id: did,
          candidatureId: cid,
          docType: rawDoc.docType || 'OTRO',
          fileName: String(rawDoc.fileName || 'documento.pdf').slice(0, 160),
          mimeType: String(rawDoc.mimeType || 'application/octet-stream').slice(0, 80),
          sizeBytes: Math.min(700000, Math.max(1, Number(rawDoc.sizeBytes || dataUrl.length))),
          dataUrl,
          uploadedByUid: actor.uid,
          uploadedByName: String(rawDoc.uploadedByName || actor.displayName).slice(0, 120),
          authorizedUids: authList,
          createdAt: serverTimestamp(),
        });
        documentsCount++;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `candidatures/${cid}/documents/${did}`);
      }
    }
  }

  // 4. List versions (append-only)
  onProgress?.({ phase: 'Importando historial de versiones en Firebase', completed: 4, total: totalSteps });
  let versionsCount = 0;
  for (const rawVer of Array.isArray(backup.listVersions) ? backup.listVersions : []) {
    if (!rawVer || typeof rawVer !== 'object') continue;
    const cid = sanitizeDocId(String(rawVer.candidatureId || ''), 'cand');
    if (!candIds.has(cid)) continue;
    const vid = sanitizeDocId(String(rawVer.id || ''), 'ver');
    const snapshotSublists = Array.isArray(rawVer.snapshotSublists)
      ? rawVer.snapshotSublists
      : [];
    if (snapshotSublists.length === 0) continue;

    const verRef = doc(db, 'list_versions', vid);
    const existingVer = await getDoc(verRef);
    if (existingVer.exists()) continue;

    try {
      await setDoc(
        verRef,
        stripUndefinedDeep({
          id: vid,
          candidatureId: cid,
          moduleType: String(rawVer.moduleType || 'NACIONAL_PRESIDENCIA').slice(0, 64),
          title: String(rawVer.title || 'Versión').slice(0, 180),
          versionNumber: Math.max(1, Number(rawVer.versionNumber || 1)),
          changeNote: String(rawVer.changeNote || 'Versión migrada').slice(0, 300),
          snapshotSublists,
          totalCandidates: Math.max(1, Number(rawVer.totalCandidates || 1)),
          createdByUid: actor.uid,
          createdByName: String(rawVer.createdByName || actor.displayName).slice(0, 120),
          authorizedUids: authList,
          createdAt: serverTimestamp(),
        })
      );
      versionsCount++;
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `list_versions/${vid}`);
    }
  }

  // 5. Sync system_directory/global
  onProgress?.({ phase: 'Actualizando directorio de Firebase', completed: 5, total: totalSteps });
  try {
    await setDoc(doc(db, 'system_directory', 'global'), {
      id: 'global',
      staffUids: Array.from(new Set([...(dir?.staffUids || []), actor.uid])).slice(0, 50),
      candidatureIds: Array.from(candIds).slice(0, 500),
      invitationIds: Array.from(invIds).slice(0, 200),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'system_directory/global');
  }

  return {
    padronCount: 0, // Padrón 2026 es de solo lectura en Turso
    candidaturesCount,
    documentsCount,
    versionsCount,
    invitationsCount,
    hasSeatParams,
  };
}
