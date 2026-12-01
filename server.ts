import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient, type Client, type InValue } from '@libsql/client';
import express, { type NextFunction, type Request, type Response } from 'express';

const PORT = Number(process.env.PORT || 3000);
const ROOT_DIR = process.cwd();
const CONFIG_PATH = path.resolve(ROOT_DIR, 'firebase-applet-config.json');

interface FirebaseAppletConfig {
  projectId?: string;
}

function getFirebaseProjectId(): string {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw) as FirebaseAppletConfig;
    const id = String(parsed.projectId || '').trim();
    if (id) return id;
  } catch {
    // Fall back to environment variable when deployed without JSON file in cwd
  }
  return String(
    process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || ''
  ).trim();
}

const BOOTSTRAPPED_ADMIN_EMAILS = new Set([
  'fcinmobiliariapy@gmail.com',
  'luistreviso@gmail.com',
]);

type UserRole = 'admin' | 'operador' | 'revisor';

interface UserPermissions {
  alta: boolean;
  baja: boolean;
  modificacion: boolean;
}

interface ServerUserProfile {
  uid: string;
  email: string;
  displayName: string;
  role: UserRole;
  active: boolean;
  permissions: UserPermissions;
}

interface AuthedRequest extends Request {
  authUser?: {
    uid: string;
    email: string;
    displayName: string;
    emailVerified: boolean;
  };
  staffUser?: ServerUserProfile;
}

function getDefaultPermissionsForRole(role: UserRole): UserPermissions {
  if (role === 'admin') return { alta: true, baja: true, modificacion: true };
  if (role === 'revisor') return { alta: false, baja: false, modificacion: true };
  return { alta: true, baja: false, modificacion: true };
}

function getEffectivePermissions(user: ServerUserProfile): UserPermissions {
  if (user.role === 'admin') return { alta: true, baja: true, modificacion: true };
  return user.permissions || getDefaultPermissionsForRole(user.role);
}

function normalizeInviteId(email: string): string {
  return email.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
}

function makeId(prefix: string): string {
  const rand = crypto.randomBytes(4).toString('hex');
  return `${prefix}_${Date.now()}_${rand}`;
}

function sanitizeId(raw: string, fallbackPrefix: string): string {
  const clean = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 120);
  return clean || makeId(fallbackPrefix);
}

// ---------- Firebase ID Token Verification (Google x509 Certs) ----------
let cachedCerts: Record<string, string> = {};
let certCacheExpiresAt = 0;

async function getFirebasePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (now < certCacheExpiresAt && Object.keys(cachedCerts).length > 0) {
    return cachedCerts;
  }
  const resp = await fetch(
    'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
  );
  if (!resp.ok) {
    throw new Error(`No se pudieron obtener certificados de Firebase Auth (${resp.status}).`);
  }
  const cacheControl = resp.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;
  cachedCerts = (await resp.json()) as Record<string, string>;
  certCacheExpiresAt = now + Math.max(60, maxAgeSec) * 1000;
  return cachedCerts;
}

function decodeBase64Url(input: string): Buffer {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

async function verifyFirebaseIdToken(token: string) {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Token JWT inválido.');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(decodeBase64Url(headerB64).toString('utf8')) as {
    alg?: string;
    kid?: string;
  };
  const payload = JSON.parse(decodeBase64Url(payloadB64).toString('utf8')) as {
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    auth_time?: number;
    email?: string;
    email_verified?: boolean;
    name?: string;
  };

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Algoritmo de firma de token no soportado.');
  }

  const certs = await getFirebasePublicCerts();
  const certPem = certs[header.kid];
  if (!certPem) {
    throw new Error('Clave pública de Firebase Auth no encontrada.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  const signature = decodeBase64Url(sigB64);
  const isValidSig = verifier.verify(certPem, signature);
  if (!isValidSig) {
    throw new Error('Firma del token inválida.');
  }

  const projectId = getFirebaseProjectId();
  const nowSec = Math.floor(Date.now() / 1000);
  if (!projectId || payload.aud !== projectId) {
    throw new Error('Token emitido para otro proyecto de Firebase.');
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Emisor de token inválido.');
  }
  if (!payload.sub || typeof payload.sub !== 'string') {
    throw new Error('Token sin identificador de usuario (sub).');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('La sesión ha expirado. Inicie sesión nuevamente.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Token emitido con fecha futura inválida.');
  }
  if (!payload.email || payload.email_verified !== true) {
    throw new Error('Se requiere una cuenta de Google con correo verificado.');
  }

  return {
    uid: payload.sub,
    email: payload.email.trim(),
    displayName: (payload.name || payload.email).trim().slice(0, 120),
    emailVerified: true,
  };
}

// ---------- Turso Client & Schema Initialization ----------
let tursoClient: Client | null = null;
let tursoConfiguredUrl = '';
let schemaPromise: Promise<void> | null = null;
let activePadronTable = 'padron2026';
let padronHasAuditCols = true;
let padronIsReadOnlyExternal = false;
let padronHasNameIndex = false;
let padronHasDeptIndex = false;
let padronCedIsNumeric = true;
let padronSecIsNumeric = true;
let cachedPadronTotal: number | null = null;

const STATIC_PADRON_TOTAL = 5043154;
const STATIC_DEPARTAMENTOS = [
  'Capital',
  'Concepción',
  'San Pedro',
  'Cordillera',
  'Guairá',
  'Caaguazú',
  'Caazapá',
  'Itapúa',
  'Misiones',
  'Paraguarí',
  'Alto Paraná',
  'Central',
  'Ñeembucú',
  'Amambay',
  'Canindeyú',
  'Presidente Hayes',
  'Boquerón',
  'Alto Paraguay',
];

const PADRON_CANONICAL_FIELDS = [
  'cod_dpto',
  'desc_dep',
  'cod_dist',
  'desc_dis',
  'codigo_sec',
  'numero_ced',
  'apellido',
  'nombre',
  'fecha_naci',
  'fecha_afil',
  'n_partido',
  'sexo',
] as const;

const PADRON_FIELD_ALIASES: Record<(typeof PADRON_CANONICAL_FIELDS)[number], string[]> = {
  cod_dpto: ['cod_dpto', 'depart', 'cod_dep', 'dpto'],
  desc_dep: ['desc_dep', 'depart_des', 'departamento', 'dep_des'],
  cod_dist: ['cod_dist', 'distrito', 'cod_dis'],
  desc_dis: ['desc_dis', 'distrito_des', 'distrito_nombre', 'dis_des'],
  codigo_sec: ['codigo_sec', 'seccional', 'cod_sec', 'nro_sec'],
  numero_ced: ['numero_ced', 'n_cedula', 'cedula', 'ci', 'nro_ced'],
  apellido: ['apellido', 'apellidos'],
  nombre: ['nombre', 'nombres'],
  fecha_naci: ['fecha_naci', 'c_fenaci', 'fec_nac', 'fecha_nac'],
  fecha_afil: ['fecha_afil', 'fec_afil', 'fecha_afiliacion'],
  n_partido: ['n_partido', 'partido_nombre', 'partido'],
  sexo: ['sexo', 'genero'],
};

const ALLOWED_PADRON_TABLES = [
  'padron2026',
  'padron_2026',
  'Padron2026',
  'PADRON2026',
  'padron',
  'PadronANR',
  'padron_anr',
  'afiliados',
] as const;

const APP_INTERNAL_TABLES = new Set([
  'users',
  'user_invitations',
  'seat_parameters',
  'candidatures',
  'candidature_documents',
  'list_versions',
  'audit_logs',
  'notifications',
  'distritos',
]);

let padronColMap = new Map<string, string>();
let padronSelectSql = PADRON_CANONICAL_FIELDS.join(', ');
let distritoByKey = new Map<string, { desc_dep: string; desc_dis: string }>();
let deptNamesCache: string[] = [];
let deptCodesByNormName = new Map<string, number[]>();

function isValidSqlIdentifier(name: string): boolean {
  return /^[a-zA-Z0-9_]+$/.test(name);
}

function getPadronColExpr(field: string): string | null {
  const actual = padronColMap.get(field.toLowerCase());
  if (!actual || !isValidSqlIdentifier(actual)) return null;
  return `"${actual}"`;
}

function resolveCanonicalColMap(rawCols: Map<string, string>): Map<string, string> | null {
  const resolved = new Map<string, string>();
  for (const field of PADRON_CANONICAL_FIELDS) {
    for (const alias of PADRON_FIELD_ALIASES[field]) {
      const actual = rawCols.get(alias);
      if (actual && isValidSqlIdentifier(actual)) {
        resolved.set(field, actual);
        break;
      }
    }
  }
  if (!resolved.has('numero_ced')) return null;
  const cUid = rawCols.get('created_by_uid');
  const cAt = rawCols.get('created_at');
  if (cUid) resolved.set('created_by_uid', cUid);
  if (cAt) resolved.set('created_at', cAt);
  return resolved;
}

function normalizeTextKey(val: string): string {
  return val
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanPadronCedula(raw: string): string {
  return raw.replace(/[.\s]/g, '').trim();
}

function toPadronCedulaParam(raw: string): string | number | null {
  const clean = cleanPadronCedula(raw);
  if (!clean || !/^\d+$/.test(clean)) return null;
  if (padronCedIsNumeric) {
    const num = Number(clean);
    return Number.isSafeInteger(num) ? num : null;
  }
  return clean;
}

function toPadronSeccionalParam(raw: string): string | number | null {
  const cleaned = raw
    .trim()
    .replace(/^secc(?:ional)?\.?\s*/i, '')
    .replace(/[.\s]/g, '');
  if (!cleaned) return null;
  if (padronSecIsNumeric) {
    const num = Number(cleaned);
    return Number.isSafeInteger(num) ? num : null;
  }
  return /^\d+$/.test(cleaned) ? String(Number(cleaned)) : cleaned;
}

async function getPadronTotalCount(client: Client, forceRefresh = false): Promise<number> {
  if (!forceRefresh && cachedPadronTotal !== null) {
    return cachedPadronTotal;
  }

  // Avoid SELECT COUNT(*) full table scan on large external padron tables (5M+ rows)
  if (padronIsReadOnlyExternal || activePadronTable.toLowerCase() === 'padron') {
    try {
      const statRes = await client.execute({
        sql: 'SELECT stat FROM sqlite_stat1 WHERE tbl = ? LIMIT 1',
        args: [activePadronTable],
      });
      const statStr = String(statRes.rows[0]?.stat || '').trim();
      const firstNum = Number.parseInt(statStr.split(/\s+/)[0] || '', 10);
      if (Number.isFinite(firstNum) && firstNum > 0) {
        cachedPadronTotal = firstNum;
        return cachedPadronTotal;
      }
    } catch {
      // sqlite_stat1 may not exist; fall back to O(1) MAX(rowid) or static total
    }

    try {
      const maxRes = await client.execute(
        `SELECT COALESCE(MAX(rowid), 0) AS cnt FROM "${activePadronTable}"`
      );
      const maxRowId = Number(maxRes.rows[0]?.cnt ?? 0);
      if (Number.isFinite(maxRowId) && maxRowId > 0) {
        cachedPadronTotal = maxRowId;
        return cachedPadronTotal;
      }
    } catch {
      // Table might be WITHOUT ROWID; use static cached value
    }

    cachedPadronTotal = STATIC_PADRON_TOTAL;
    return cachedPadronTotal;
  }

  const maxRes = await client.execute(
    `SELECT COALESCE(MAX(rowid), 0) AS cnt FROM "${activePadronTable}"`
  ).catch(() => null);
  cachedPadronTotal = Number(maxRes?.rows[0]?.cnt ?? 0);
  return cachedPadronTotal;
}

function getTursoClient(): Client {
  const url = (process.env.TURSO_DATABASE_URL || '').trim();
  const authToken = (process.env.TURSO_AUTH_TOKEN || '').trim();
  if (!url) {
    const err = new Error(
      'Turso no está configurado. Defina TURSO_DATABASE_URL y TURSO_AUTH_TOKEN en Settings -> Secrets.'
    ) as Error & { code?: string; statusCode?: number };
    err.code = 'TURSO_NOT_CONFIGURED';
    err.statusCode = 503;
    throw err;
  }
  if (!tursoClient || tursoConfiguredUrl !== url) {
    tursoClient = createClient({
      url,
      authToken: authToken || undefined,
    });
    tursoConfiguredUrl = url;
    schemaPromise = null;
    cachedPadronTotal = null;
  }
  return tursoClient;
}

async function ensureSchema(): Promise<Client> {
  const client = getTursoClient();
  if (!schemaPromise) {
    schemaPromise = (async () => {
      // Detect existing padron2026 / padron tables in Turso
      const tablesRes = await client.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
      );
      const existingNames = tablesRes.rows
        .map((r) => String(r.name || ''))
        .filter((n) => isValidSqlIdentifier(n) && !n.startsWith('__'));

      const orderedCandidates: string[] = [];
      for (const preferred of ALLOWED_PADRON_TABLES) {
        const match = existingNames.find(
          (n) => n.toLowerCase() === preferred.toLowerCase()
        );
        if (match && !orderedCandidates.includes(match)) {
          orderedCandidates.push(match);
        }
      }
      for (const name of existingNames) {
        if (
          !APP_INTERNAL_TABLES.has(name.toLowerCase()) &&
          !orderedCandidates.includes(name)
        ) {
          orderedCandidates.push(name);
        }
      }

      // Inspect candidate tables and prefer populated tables (e.g. 5M-row padron over empty padron_anr)
      interface CandidateMeta {
        name: string;
        colMap: Map<string, string>;
        colTypes: Map<string, string>;
        hasRows: boolean;
      }
      const validCandidates: CandidateMeta[] = [];
      for (const candidate of orderedCandidates) {
        const info = await client.execute(`PRAGMA table_info("${candidate}")`);
        const rawCols = new Map<string, string>();
        const rawColTypes = new Map<string, string>();
        for (const row of info.rows) {
          const rawCol = String(row.name || '').trim();
          const rawType = String(row.type || '').trim().toUpperCase();
          if (rawCol && isValidSqlIdentifier(rawCol)) {
            rawCols.set(rawCol.toLowerCase(), rawCol);
            rawColTypes.set(rawCol.toLowerCase(), rawType);
          }
        }
        const resolved = resolveCanonicalColMap(rawCols);
        if (resolved) {
          const probe = await client
            .execute(`SELECT 1 FROM "${candidate}" LIMIT 1`)
            .catch(() => ({ rows: [] as unknown[] }));
          validCandidates.push({
            name: candidate,
            colMap: resolved,
            colTypes: rawColTypes,
            hasRows: probe.rows.length > 0,
          });
        }
      }

      const chosen =
        validCandidates.find((c) => c.hasRows) || validCandidates[0] || null;

      if (chosen) {
        activePadronTable = chosen.name;
        padronColMap = chosen.colMap;
        padronHasAuditCols =
          chosen.colMap.has('created_by_uid') && chosen.colMap.has('created_at');
        padronIsReadOnlyExternal = !padronHasAuditCols;

        const actualCedCol = chosen.colMap.get('numero_ced');
        const actualSecCol = chosen.colMap.get('codigo_sec');
        const declaredCedType = actualCedCol
          ? chosen.colTypes.get(actualCedCol.toLowerCase()) || ''
          : '';
        const declaredSecType = actualSecCol
          ? chosen.colTypes.get(actualSecCol.toLowerCase()) || ''
          : '';

        let sampleCedType = '';
        let sampleSecType = '';
        if (chosen.hasRows && (actualCedCol || actualSecCol)) {
          const typeProbe = await client
            .execute(
              `SELECT ${actualCedCol ? `typeof("${actualCedCol}") AS ced_type` : `'text' AS ced_type`}, ${
                actualSecCol ? `typeof("${actualSecCol}") AS sec_type` : `'text' AS sec_type`
              } FROM "${chosen.name}" LIMIT 1`
            )
            .catch(() => null);
          sampleCedType = String(typeProbe?.rows[0]?.ced_type || '').toLowerCase();
          sampleSecType = String(typeProbe?.rows[0]?.sec_type || '').toLowerCase();
        }

        const isNumericAffinity = (sampleType: string, declaredType: string, fallback: boolean) => {
          if (sampleType === 'integer' || sampleType === 'real') return true;
          if (sampleType === 'text') return false;
          if (/INT|NUM|REAL|DEC/i.test(declaredType)) return true;
          if (/CHAR|CLOB|TEXT/i.test(declaredType)) return false;
          return fallback;
        };

        padronCedIsNumeric = isNumericAffinity(
          sampleCedType,
          declaredCedType,
          padronIsReadOnlyExternal
        );
        padronSecIsNumeric = isNumericAffinity(
          sampleSecType,
          declaredSecType,
          padronIsReadOnlyExternal
        );
      } else {
        activePadronTable = 'padron2026';
        padronHasAuditCols = true;
        padronIsReadOnlyExternal = false;
        padronCedIsNumeric = false;
        padronSecIsNumeric = false;
        await client.execute(`
          CREATE TABLE IF NOT EXISTS "padron2026" (
            numero_ced TEXT PRIMARY KEY,
            cod_dpto TEXT NOT NULL DEFAULT '00',
            desc_dep TEXT NOT NULL DEFAULT 'Capital',
            cod_dist TEXT NOT NULL DEFAULT '001',
            desc_dis TEXT NOT NULL DEFAULT 'Asunción',
            codigo_sec TEXT NOT NULL DEFAULT '1',
            apellido TEXT NOT NULL DEFAULT '',
            nombre TEXT NOT NULL DEFAULT '',
            fecha_naci TEXT NOT NULL DEFAULT '1980-01-01',
            fecha_afil TEXT NOT NULL DEFAULT '2012-09-11',
            created_by_uid TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `);
        padronColMap = new Map<string, string>([
          ...PADRON_CANONICAL_FIELDS.map((f) => [f, f] as [string, string]),
          ['created_by_uid', 'created_by_uid'],
          ['created_at', 'created_at'],
        ]);
      }

      padronSelectSql = PADRON_CANONICAL_FIELDS.map((field) => {
        const actual = padronColMap.get(field);
        return actual && isValidSqlIdentifier(actual)
          ? `"${actual}" AS ${field}`
          : `'' AS ${field}`;
      }).join(', ');

      // Load optional distritos lookup table (e.g. 250 rows in padron2026)
      distritoByKey = new Map();
      deptNamesCache = [];
      deptCodesByNormName = new Map();
      const distritosTable = existingNames.find((n) => n.toLowerCase() === 'distritos');
      if (distritosTable) {
        const dRes = await client
          .execute(`SELECT DEPART, DEPART_DES, DISTRITO, DISTRITO_DES FROM "${distritosTable}"`)
          .catch(() => ({ rows: [] as Record<string, unknown>[] }));
        const seenDepts = new Set<string>();
        for (const r of dRes.rows) {
          const depNum = Number(r.DEPART);
          const distNum = Number(r.DISTRITO);
          const depDes = String(r.DEPART_DES || '').trim();
          const distDes = String(r.DISTRITO_DES || '').trim();
          if (Number.isFinite(depNum) && Number.isFinite(distNum)) {
            distritoByKey.set(`${depNum}:${distNum}`, { desc_dep: depDes, desc_dis: distDes });
          }
          if (depDes && !seenDepts.has(depDes)) {
            seenDepts.add(depDes);
            deptNamesCache.push(depDes);
          }
          if (depDes && Number.isFinite(depNum)) {
            const norm = normalizeTextKey(depDes);
            const arr = deptCodesByNormName.get(norm) || [];
            if (!arr.includes(depNum)) arr.push(depNum);
            deptCodesByNormName.set(norm, arr);
          }
        }
        deptNamesCache.sort((a, b) => a.localeCompare(b, 'es'));
      }

      // Inspect existing indexes; never trigger heavy CREATE INDEX on large external tables
      const actualCedName = (padronColMap.get('numero_ced') || 'numero_ced').toLowerCase();
      const actualApName = (padronColMap.get('apellido') || '').toLowerCase();
      const actualDepName = (padronColMap.get('desc_dep') || '').toLowerCase();
      let hasCedIndex = false;
      padronHasNameIndex = false;
      padronHasDeptIndex = false;
      try {
        const idxList = await client.execute(`PRAGMA index_list("${activePadronTable}")`);
        for (const idx of idxList.rows) {
          const idxName = String(idx.name || '').trim();
          if (!idxName || !isValidSqlIdentifier(idxName)) continue;
          const idxInfo = await client.execute(`PRAGMA index_info("${idxName}")`);
          const firstCol = String(idxInfo.rows[0]?.name || '').toLowerCase();
          if (firstCol === actualCedName) hasCedIndex = true;
          if (actualApName && firstCol === actualApName) padronHasNameIndex = true;
          if (actualDepName && firstCol === actualDepName) padronHasDeptIndex = true;
        }
      } catch {
        // Ignore PRAGMA index_list errors
      }

      if (!chosen) {
        const cedCol = getPadronColExpr('numero_ced');
        if (cedCol && !hasCedIndex) {
          await client.execute(
            `CREATE INDEX IF NOT EXISTS idx_padron_numero_ced ON "${activePadronTable}"(${cedCol})`
          );
        }
        const apCol = getPadronColExpr('apellido');
        const nomCol = getPadronColExpr('nombre');
        if (apCol && nomCol) {
          await client.execute(
            `CREATE INDEX IF NOT EXISTS idx_padron_apellido_nombre ON "${activePadronTable}"(${apCol}, ${nomCol})`
          );
          padronHasNameIndex = true;
        }
        const depCol = getPadronColExpr('desc_dep');
        if (depCol) {
          await client.execute(
            `CREATE INDEX IF NOT EXISTS idx_padron_desc_dep ON "${activePadronTable}"(${depCol})`
          );
          padronHasDeptIndex = true;
        }
      }

      await getPadronTotalCount(client, true);

      await client.execute(`
        CREATE TABLE IF NOT EXISTS users (
          uid TEXT PRIMARY KEY,
          email TEXT NOT NULL,
          display_name TEXT NOT NULL,
          role TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          permissions_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);

      await client.execute(`
        CREATE TABLE IF NOT EXISTS user_invitations (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL,
          display_name TEXT NOT NULL,
          role TEXT NOT NULL,
          permissions_json TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_by_uid TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);

      await client.execute(`
        CREATE TABLE IF NOT EXISTS seat_parameters (
          id TEXT PRIMARY KEY,
          data_json TEXT NOT NULL,
          updated_by_uid TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);

      await client.execute(`
        CREATE TABLE IF NOT EXISTS candidatures (
          id TEXT PRIMARY KEY,
          module_type TEXT NOT NULL,
          title TEXT NOT NULL,
          movement_name TEXT NOT NULL,
          list_number TEXT NOT NULL,
          departamento TEXT NOT NULL DEFAULT '',
          seccional TEXT NOT NULL DEFAULT '',
          sublists_json TEXT NOT NULL,
          total_candidates INTEGER NOT NULL,
          required_candidates INTEGER NOT NULL,
          is_complete INTEGER NOT NULL,
          review_status TEXT NOT NULL,
          review_comment TEXT NOT NULL DEFAULT '',
          reviewed_by_uid TEXT NOT NULL DEFAULT '',
          version_number INTEGER NOT NULL DEFAULT 1,
          fiscalizacion_json TEXT,
          created_by_uid TEXT NOT NULL,
          created_by_name TEXT NOT NULL,
          authorized_uids_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);

      await client.execute(`
        UPDATE candidatures
        SET review_status = 'INCOMPLETA'
        WHERE is_complete = 0 AND review_status IN ('OBSERVADA', 'PENDIENTE')
      `);

      await client.execute(`
        CREATE TABLE IF NOT EXISTS candidature_documents (
          id TEXT PRIMARY KEY,
          candidature_id TEXT NOT NULL,
          doc_type TEXT NOT NULL,
          file_name TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          data_url TEXT NOT NULL,
          uploaded_by_uid TEXT NOT NULL,
          uploaded_by_name TEXT NOT NULL,
          authorized_uids_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        )
      `);

      await client.execute(`
        CREATE TABLE IF NOT EXISTS list_versions (
          id TEXT PRIMARY KEY,
          candidature_id TEXT NOT NULL,
          module_type TEXT NOT NULL,
          title TEXT NOT NULL,
          version_number INTEGER NOT NULL,
          change_note TEXT NOT NULL,
          snapshot_sublists_json TEXT NOT NULL,
          total_candidates INTEGER NOT NULL,
          created_by_uid TEXT NOT NULL,
          created_by_name TEXT NOT NULL,
          authorized_uids_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        )
      `);

      await client.execute(`
        CREATE TABLE IF NOT EXISTS audit_logs (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          summary TEXT NOT NULL,
          actor_uid TEXT NOT NULL,
          actor_name TEXT NOT NULL,
          actor_role TEXT NOT NULL,
          authorized_uids_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        )
      `);

      await client.execute(`
        CREATE TABLE IF NOT EXISTS notifications (
          id TEXT PRIMARY KEY,
          target_uid TEXT NOT NULL,
          title TEXT NOT NULL,
          message TEXT NOT NULL,
          category TEXT NOT NULL,
          read INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        )
      `);
    })().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  await schemaPromise;
  return client;
}

function mapPadronRow(r: Record<string, unknown>) {
  const cleanStr = (val: unknown, fallback = '') => {
    if (val === null || val === undefined) return fallback;
    const s = String(val).trim();
    return s || fallback;
  };
  const rawDept = cleanStr(r.cod_dpto, '0');
  const rawDist = cleanStr(r.cod_dist, '0');
  const deptNum = /^\d+$/.test(rawDept) ? Number(rawDept) : NaN;
  const distNum = /^\d+$/.test(rawDist) ? Number(rawDist) : NaN;
  const lookupGeo =
    Number.isFinite(deptNum) && Number.isFinite(distNum)
      ? distritoByKey.get(`${deptNum}:${distNum}`)
      : undefined;

  const cod_dpto = /^\d+$/.test(rawDept) ? rawDept.padStart(2, '0') : rawDept || '00';
  const cod_dist = /^\d+$/.test(rawDist) ? rawDist.padStart(3, '0') : rawDist || '001';
  const desc_dep = cleanStr(r.desc_dep, '') || lookupGeo?.desc_dep || 'Capital';
  const desc_dis = cleanStr(r.desc_dis, '') || lookupGeo?.desc_dis || 'Asunción';
  const rawSec = cleanStr(r.codigo_sec, '1');
  const codigo_sec = /^\d+$/.test(rawSec) ? String(Number(rawSec)) : rawSec;

  return {
    cod_dpto,
    desc_dep,
    cod_dist,
    desc_dis,
    codigo_sec,
    numero_ced: cleanStr(r.numero_ced, ''),
    apellido: cleanStr(r.apellido, ''),
    nombre: cleanStr(r.nombre, ''),
    fecha_naci: cleanStr(r.fecha_naci, ''),
    fecha_afil: cleanStr(r.fecha_afil, ''),
    n_partido: cleanStr(r.n_partido, ''),
    sexo: cleanStr(r.sexo, ''),
  };
}

function mapUserRow(r: Record<string, unknown>): ServerUserProfile {
  const roleRaw = String(r.role || 'operador');
  const role: UserRole =
    roleRaw === 'admin' || roleRaw === 'revisor' ? roleRaw : 'operador';
  let permissions = getDefaultPermissionsForRole(role);
  try {
    if (typeof r.permissions_json === 'string') {
      const parsed = JSON.parse(r.permissions_json) as Partial<UserPermissions>;
      permissions = {
        alta: Boolean(parsed.alta),
        baja: Boolean(parsed.baja),
        modificacion: Boolean(parsed.modificacion),
      };
    }
  } catch {
    // Fallback to role defaults
  }
  return {
    uid: String(r.uid),
    email: String(r.email),
    displayName: String(r.display_name),
    role,
    active: Number(r.active ?? 1) === 1,
    permissions: role === 'admin' ? getDefaultPermissionsForRole('admin') : permissions,
  };
}

function mapCandidatureRow(r: Record<string, unknown>) {
  return {
    id: String(r.id),
    moduleType: String(r.module_type),
    title: String(r.title),
    movementName: String(r.movement_name),
    listNumber: String(r.list_number),
    departamento: String(r.departamento || ''),
    seccional: String(r.seccional || ''),
    sublists: JSON.parse(String(r.sublists_json || '[]')),
    totalCandidates: Number(r.total_candidates || 0),
    requiredCandidates: Number(r.required_candidates || 0),
    isComplete: Number(r.is_complete || 0) === 1,
    reviewStatus: String(r.review_status || 'PENDIENTE'),
    reviewComment: String(r.review_comment || ''),
    reviewedByUid: String(r.reviewed_by_uid || ''),
    versionNumber: Number(r.version_number || 1),
    fiscalizacion:
      typeof r.fiscalizacion_json === 'string' && r.fiscalizacion_json
        ? JSON.parse(r.fiscalizacion_json)
        : undefined,
    createdByUid: String(r.created_by_uid),
    createdByName: String(r.created_by_name),
    authorizedUids: JSON.parse(String(r.authorized_uids_json || '[]')),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

async function ensureServerUserProfile(
  client: Client,
  authUser: { uid: string; email: string; displayName: string }
): Promise<ServerUserProfile> {
  const nowIso = new Date().toISOString();
  const isBootAdmin = BOOTSTRAPPED_ADMIN_EMAILS.has(authUser.email.toLowerCase());

  const existingRes = await client.execute({
    sql: 'SELECT * FROM users WHERE uid = ? LIMIT 1',
    args: [authUser.uid],
  });

  if (existingRes.rows.length === 0) {
    const inviteId = normalizeInviteId(authUser.email);
    const invRes = await client.execute({
      sql: 'SELECT * FROM user_invitations WHERE id = ? OR LOWER(email) = LOWER(?) LIMIT 1',
      args: [inviteId, authUser.email],
    });
    const inv = invRes.rows[0] as Record<string, unknown> | undefined;

    const assignedRole: UserRole = isBootAdmin
      ? 'admin'
      : inv && (inv.role === 'admin' || inv.role === 'revisor' || inv.role === 'operador')
        ? (inv.role as UserRole)
        : 'operador';
    const assignedActive = isBootAdmin
      ? true
      : inv
        ? Number(inv.active ?? 1) === 1
        : true;
    let assignedPerms = getDefaultPermissionsForRole(assignedRole);
    if (!isBootAdmin && inv && typeof inv.permissions_json === 'string') {
      try {
        const p = JSON.parse(inv.permissions_json) as Partial<UserPermissions>;
        assignedPerms = {
          alta: Boolean(p.alta),
          baja: Boolean(p.baja),
          modificacion: Boolean(p.modificacion),
        };
      } catch {
        // Keep role defaults
      }
    }

    const displayName = (
      (inv && typeof inv.display_name === 'string' && inv.display_name) ||
      authUser.displayName ||
      authUser.email
    ).slice(0, 120);

    await client.execute({
      sql: `INSERT INTO users (uid, email, display_name, role, active, permissions_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        authUser.uid,
        authUser.email,
        displayName,
        assignedRole,
        assignedActive ? 1 : 0,
        JSON.stringify(assignedPerms),
        nowIso,
        nowIso,
      ],
    });

    return {
      uid: authUser.uid,
      email: authUser.email,
      displayName,
      role: assignedRole,
      active: assignedActive,
      permissions: assignedPerms,
    };
  }

  let profile = mapUserRow(existingRes.rows[0] as Record<string, unknown>);
  if (isBootAdmin && (profile.role !== 'admin' || !profile.active)) {
    const adminPerms = getDefaultPermissionsForRole('admin');
    await client.execute({
      sql: `UPDATE users SET role = 'admin', active = 1, permissions_json = ?, updated_at = ? WHERE uid = ?`,
      args: [JSON.stringify(adminPerms), nowIso, authUser.uid],
    });
    profile = {
      ...profile,
      role: 'admin',
      active: true,
      permissions: adminPerms,
    };
  } else if (authUser.displayName && authUser.displayName !== profile.displayName) {
    await client.execute({
      sql: 'UPDATE users SET display_name = ?, updated_at = ? WHERE uid = ?',
      args: [authUser.displayName.slice(0, 120), nowIso, authUser.uid],
    });
    profile.displayName = authUser.displayName.slice(0, 120);
  }
  return profile;
}

async function getAllStaffUids(client: Client): Promise<string[]> {
  const res = await client.execute('SELECT uid FROM users WHERE active = 1');
  return res.rows.map((r) => String(r.uid)).slice(0, 100);
}

async function writeAuditLog(
  client: Client,
  actor: ServerUserProfile,
  action: string,
  entityType: string,
  entityId: string,
  summary: string
) {
  const staffUids = await getAllStaffUids(client);
  await client.execute({
    sql: `INSERT INTO audit_logs (id, action, entity_type, entity_id, summary, actor_uid, actor_name, actor_role, authorized_uids_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      makeId('log'),
      action.slice(0, 64),
      entityType.slice(0, 64),
      entityId.slice(0, 128),
      summary.slice(0, 400),
      actor.uid,
      actor.displayName.slice(0, 120),
      actor.role,
      JSON.stringify(staffUids.length > 0 ? staffUids : [actor.uid]),
      new Date().toISOString(),
    ],
  });
}

async function createNotificationsForStaff(
  client: Client,
  targetUids: string[],
  title: string,
  message: string,
  category: 'CONFIRMACION' | 'REVISION' | 'VENCIMIENTO' | 'SISTEMA'
) {
  const unique = Array.from(new Set(targetUids)).filter(Boolean).slice(0, 30);
  const nowIso = new Date().toISOString();
  for (const uid of unique) {
    await client.execute({
      sql: `INSERT INTO notifications (id, target_uid, title, message, category, read, created_at)
            VALUES (?, ?, ?, ?, ?, 0, ?)`,
      args: [makeId('notif'), uid, title.slice(0, 140), message.slice(0, 400), category, nowIso],
    });
  }
}

// ---------- Express App & Auth Middleware ----------
const app = express();
app.use(express.json({ limit: '15mb' }));

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Sesión no autenticada (falta Bearer token).' });
      return;
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      res.status(401).json({ error: 'Token vacío.' });
      return;
    }
    const verified = await verifyFirebaseIdToken(token);
    req.authUser = verified;
    const client = await ensureSchema();
    const staffUser = await ensureServerUserProfile(client, verified);
    if (!staffUser.active) {
      res.status(403).json({
        error: 'Cuenta suspendida. Contacte con el Administrador del sistema.',
      });
      return;
    }
    req.staffUser = staffUser;
    next();
  } catch (err) {
    const typed = err as Error & { code?: string; statusCode?: number };
    const status = typed.statusCode || 401;
    res.status(status).json({
      code: typed.code || 'AUTH_OR_DB_ERROR',
      error: typed.message || 'No autorizado.',
    });
  }
}

function handleApiError(res: Response, err: unknown, fallback: string) {
  const typed = err as Error & { code?: string; statusCode?: number };
  const status = typed.statusCode || 500;
  console.error(fallback, err);
  res.status(status).json({
    code: typed.code || 'SERVER_ERROR',
    error: typed.message || fallback,
  });
}

// Health check
app.get('/api/health', async (_req: Request, res: Response) => {
  const tursoConfigured = Boolean((process.env.TURSO_DATABASE_URL || '').trim());
  if (!tursoConfigured) {
    res.json({
      ok: true,
      tursoConfigured: false,
      projectId: getFirebaseProjectId(),
    });
    return;
  }
  try {
    const client = await ensureSchema();
    const totalCount = await getPadronTotalCount(client);
    res.json({
      ok: true,
      tursoConfigured: true,
      projectId: getFirebaseProjectId(),
      padronTable: activePadronTable,
      padronCount: totalCount,
    });
  } catch (err) {
    handleApiError(res, err, 'Error verificando conexión con Turso.');
  }
});

// Session bootstrap
app.post('/api/auth/session', requireAuth, async (req: AuthedRequest, res: Response) => {
  res.json({ user: req.staffUser });
});

app.get('/api/bootstrap', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const client = await ensureSchema();
    const user = req.staffUser!;

    const [
      seatRes,
      totalCount,
      deptRows,
      sampleRes,
      candRes,
      verRes,
      auditRes,
      notifRes,
    ] = await Promise.all([
      client.execute("SELECT data_json FROM seat_parameters WHERE id = 'anr_2027' LIMIT 1"),
      getPadronTotalCount(client),
      Promise.resolve(deptNamesCache.length > 0 ? deptNamesCache : STATIC_DEPARTAMENTOS),
      client.execute(`SELECT ${padronSelectSql} FROM "${activePadronTable}" LIMIT 50`),
      client.execute('SELECT * FROM candidatures ORDER BY updated_at DESC'),
      client.execute('SELECT * FROM list_versions ORDER BY created_at DESC LIMIT 300'),
      client.execute('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 300'),
      client.execute({
        sql: 'SELECT * FROM notifications WHERE target_uid = ? ORDER BY created_at DESC LIMIT 100',
        args: [user.uid],
      }),
    ]);

    const seatParams =
      seatRes.rows[0]?.data_json
        ? JSON.parse(String(seatRes.rows[0].data_json))
        : null;

    let staffProfiles: ServerUserProfile[] = [];
    let userInvitations: unknown[] = [];
    if (user.role === 'admin') {
      const [uRes, iRes] = await Promise.all([
        client.execute('SELECT * FROM users ORDER BY email ASC'),
        client.execute('SELECT * FROM user_invitations ORDER BY email ASC'),
      ]);
      staffProfiles = uRes.rows.map((r) => mapUserRow(r as Record<string, unknown>));
      userInvitations = iRes.rows.map((r) => ({
        id: String(r.id),
        email: String(r.email),
        displayName: String(r.display_name),
        role: String(r.role),
        permissions: JSON.parse(String(r.permissions_json || '{}')),
        active: Number(r.active ?? 1) === 1,
        createdByUid: String(r.created_by_uid || ''),
        createdAt: String(r.created_at || ''),
        updatedAt: String(r.updated_at || ''),
      }));
    }

    res.json({
      seatParams,
      padronStats: {
        totalCount,
        departments: deptRows,
        sampleRecords: sampleRes.rows.map((r) => mapPadronRow(r as Record<string, unknown>)),
        tableName: activePadronTable,
      },
      candidatures: candRes.rows.map((r) => mapCandidatureRow(r as Record<string, unknown>)),
      listVersions: verRes.rows.map((r) => ({
        id: String(r.id),
        candidatureId: String(r.candidature_id),
        moduleType: String(r.module_type),
        title: String(r.title),
        versionNumber: Number(r.version_number || 1),
        changeNote: String(r.change_note || ''),
        snapshotSublists: JSON.parse(String(r.snapshot_sublists_json || '[]')),
        totalCandidates: Number(r.total_candidates || 0),
        createdByUid: String(r.created_by_uid),
        createdByName: String(r.created_by_name),
        authorizedUids: JSON.parse(String(r.authorized_uids_json || '[]')),
        createdAt: String(r.created_at || ''),
      })),
      auditLogs: auditRes.rows.map((r) => ({
        id: String(r.id),
        action: String(r.action),
        entityType: String(r.entity_type),
        entityId: String(r.entity_id),
        summary: String(r.summary),
        actorUid: String(r.actor_uid),
        actorName: String(r.actor_name),
        actorRole: String(r.actor_role),
        authorizedUids: JSON.parse(String(r.authorized_uids_json || '[]')),
        createdAt: String(r.created_at || ''),
      })),
      notifications: notifRes.rows.map((r) => ({
        id: String(r.id),
        targetUid: String(r.target_uid),
        title: String(r.title),
        message: String(r.message),
        category: String(r.category),
        read: Number(r.read || 0) === 1,
        createdAt: String(r.created_at || ''),
      })),
      staffProfiles,
      userInvitations,
    });
  } catch (err) {
    handleApiError(res, err, 'Error cargando datos iniciales desde Turso.');
  }
});

// ---------- Padron2026 Routes (Turso, indexed by idx_cedula & idx_padron_seccional) ----------
app.get('/api/padron/stats', requireAuth, async (_req: AuthedRequest, res: Response) => {
  try {
    const client = await ensureSchema();
    const [totalCount, deptRows, sampleRes] = await Promise.all([
      getPadronTotalCount(client),
      Promise.resolve(deptNamesCache.length > 0 ? deptNamesCache : STATIC_DEPARTAMENTOS),
      client.execute(`SELECT ${padronSelectSql} FROM "${activePadronTable}" LIMIT 50`),
    ]);
    res.json({
      totalCount,
      departments: deptRows,
      sampleRecords: sampleRes.rows.map((r) => mapPadronRow(r as Record<string, unknown>)),
      tableName: activePadronTable,
    });
  } catch (err) {
    handleApiError(res, err, 'Error consultando estadísticas del padrón en Turso.');
  }
});

app.get('/api/padron/lookup', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const client = await ensureSchema();
    const cedParam = toPadronCedulaParam(
      String(req.query.numero_ced || req.query.cedula || '')
    );
    if (cedParam === null) {
      res.json({ record: null, tableName: activePadronTable });
      return;
    }

    const cedCol = getPadronColExpr('numero_ced') || '"numero_ced"';
    const result = await client.execute({
      sql: `SELECT ${padronSelectSql}
            FROM "${activePadronTable}"
            WHERE ${cedCol} = ?
            LIMIT 1`,
      args: [cedParam],
    });

    res.json({
      record: result.rows[0]
        ? mapPadronRow(result.rows[0] as Record<string, unknown>)
        : null,
      tableName: activePadronTable,
    });
  } catch (err) {
    handleApiError(res, err, 'Error buscando por índice numérico numero_ced en Turso.');
  }
});

app.post('/api/padron/lookup-batch', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const rawCedulas = Array.isArray(req.body?.cedulas) ? req.body.cedulas.slice(0, 500) : [];
    if (rawCedulas.length === 0) {
      res.json({ records: [] });
      return;
    }

    const client = await ensureSchema();
    const cedCol = getPadronColExpr('numero_ced') || '"numero_ced"';
    const lookupTokens: InValue[] = [];
    const seenTokens = new Set<string | number>();
    for (const raw of rawCedulas) {
      const cedParam = toPadronCedulaParam(String(raw || ''));
      if (cedParam !== null && !seenTokens.has(cedParam)) {
        seenTokens.add(cedParam);
        lookupTokens.push(cedParam);
      }
    }
    if (lookupTokens.length === 0) {
      res.json({ records: [] });
      return;
    }

    const records: ReturnType<typeof mapPadronRow>[] = [];
    for (let i = 0; i < lookupTokens.length; i += 100) {
      const chunk = lookupTokens.slice(i, i + 100);
      const placeholders = chunk.map(() => '?').join(',');
      const r = await client.execute({
        sql: `SELECT ${padronSelectSql}
              FROM "${activePadronTable}"
              WHERE ${cedCol} IN (${placeholders})`,
        args: chunk,
      });
      for (const row of r.rows) {
        records.push(mapPadronRow(row as Record<string, unknown>));
      }
    }
    res.json({ records });
  } catch (err) {
    handleApiError(res, err, 'Error consultando lote de numero_ced en Turso.');
  }
});

app.get('/api/padron/search', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const q = String(req.query.q || '');
    const departamento = String(req.query.departamento || 'TODOS').trim();
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize || 25) || 25));

    const client = await ensureSchema();
    const cedParam = toPadronCedulaParam(q);

    // Strictly numeric indexed lookup on numero_ced (direct = comparison, no full scan)
    if (cedParam === null || page > 1) {
      res.json({
        total: 0,
        page,
        pageSize,
        tableName: activePadronTable,
        records: [],
      });
      return;
    }

    const cedCol = getPadronColExpr('numero_ced') || '"numero_ced"';
    const rowsRes = await client.execute({
      sql: `SELECT ${padronSelectSql}
            FROM "${activePadronTable}"
            WHERE ${cedCol} = ?
            LIMIT 1`,
      args: [cedParam],
    });

    let records = rowsRes.rows.map((r) => mapPadronRow(r as Record<string, unknown>));
    if (departamento && departamento !== 'TODOS') {
      const targetDep = normalizeTextKey(departamento);
      records = records.filter((rec) => normalizeTextKey(rec.desc_dep) === targetDep);
    }

    res.json({
      total: records.length,
      page,
      pageSize,
      tableName: activePadronTable,
      records,
    });
  } catch (err) {
    handleApiError(res, err, 'Error buscando por índice numérico numero_ced en Turso.');
  }
});

app.get('/api/padron/eligible', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const departamento = String(req.query.departamento || '').trim();
    const seccional = String(req.query.seccional || '').trim();
    const limit = Math.min(250, Math.max(1, Number(req.query.limit || 100) || 100));

    const client = await ensureSchema();
    const depCol = getPadronColExpr('desc_dep');
    const codDptoCol = getPadronColExpr('cod_dpto');
    const secCol = getPadronColExpr('codigo_sec');

    if (seccional && secCol) {
      const secParam = toPadronSeccionalParam(seccional);
      if (secParam === null) {
        res.json({ records: [] });
        return;
      }

      const fetchLimit = departamento ? Math.min(500, limit * 2) : limit;
      const rowsRes = await client.execute({
        sql: `SELECT ${padronSelectSql}
              FROM "${activePadronTable}"
              WHERE ${secCol} = ?
              LIMIT ?`,
        args: [secParam, fetchLimit],
      });

      let records = rowsRes.rows.map((r) => mapPadronRow(r as Record<string, unknown>));
      if (departamento) {
        const targetDep = normalizeTextKey(departamento);
        const filtered = records.filter((rec) => normalizeTextKey(rec.desc_dep) === targetDep);
        if (filtered.length > 0) {
          records = filtered;
        }
      }
      res.json({ records: records.slice(0, limit) });
      return;
    }

    const whereParts: string[] = [];
    const args: InValue[] = [];
    if (departamento) {
      if (codDptoCol) {
        const codes = deptCodesByNormName.get(normalizeTextKey(departamento)) || [];
        if (codes.length > 0) {
          whereParts.push(`${codDptoCol} IN (${codes.map(() => '?').join(',')})`);
          args.push(...codes);
        }
      }
      if (whereParts.length === 0 && depCol) {
        whereParts.push(`${depCol} = ?`);
        args.push(departamento.trim());
      }
    }

    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    const rowsRes = await client.execute({
      sql: `SELECT ${padronSelectSql}
            FROM "${activePadronTable}" ${whereClause}
            LIMIT ?`,
      args: [...args, limit],
    });
    res.json({
      records: rowsRes.rows.map((r) => mapPadronRow(r as Record<string, unknown>)),
    });
  } catch (err) {
    handleApiError(res, err, 'Error consultando afiliados disponibles en Turso.');
  }
});

// ---------- Seat Parameters Routes ----------
app.put('/api/seat-parameters', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    if (actor.role !== 'admin') {
      res.status(403).json({ error: 'Solo un Administrador puede editar parámetros.' });
      return;
    }
    const params = req.body?.seatParams;
    if (!params || typeof params !== 'object') {
      res.status(400).json({ error: 'Parámetros inválidos.' });
      return;
    }
    const client = await ensureSchema();
    const nowIso = new Date().toISOString();
    const payload = { ...params, id: 'anr_2027', updatedByUid: actor.uid, updatedAt: nowIso };
    await client.execute({
      sql: `INSERT OR REPLACE INTO seat_parameters (id, data_json, updated_by_uid, updated_at)
            VALUES ('anr_2027', ?, ?, ?)`,
      args: [JSON.stringify(payload), actor.uid, nowIso],
    });
    await writeAuditLog(
      client,
      actor,
      'UPDATE_SEAT_PARAMETERS',
      'seat_parameters',
      'anr_2027',
      'Actualización de parámetros de escaños y plazos electorales en Turso.'
    );
    res.json({ seatParams: payload });
  } catch (err) {
    handleApiError(res, err, 'Error guardando parámetros en Turso.');
  }
});

// ---------- Candidatures & Subcollections (Turso) ----------
app.post('/api/candidatures', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    const perms = getEffectivePermissions(actor);
    const body = (req.body || {}) as Record<string, unknown>;
    const existingId = typeof body.existingId === 'string' && body.existingId.trim() ? body.existingId.trim() : null;
    const isUpdate = Boolean(existingId);

    if (isUpdate && !perms.modificacion && actor.role !== 'admin') {
      res.status(403).json({ error: 'Su usuario no posee permiso de Modificación.' });
      return;
    }
    if (!isUpdate && !perms.alta && actor.role !== 'admin') {
      res.status(403).json({ error: 'Su usuario no posee permiso de Alta.' });
      return;
    }

    const client = await ensureSchema();
    const nowIso = new Date().toISOString();
    const candId = existingId ? sanitizeId(existingId, 'cand') : makeId('cand');

    const sublists = Array.isArray(body.sublists) ? body.sublists : [];
    const totalCandidates = Number(body.totalCandidates || 0);
    const requiredCandidates = Number(body.requiredCandidates || 0);
    const isComplete = Boolean(body.isComplete);
    const hasObservations = Boolean(body.hasObservations);
    const manualObs = String(body.observationNote || '').trim();

    if (sublists.length === 0 || totalCandidates < 1 || requiredCandidates < 1) {
      res.status(400).json({ error: 'La candidatura debe contener al menos un candidato válido.' });
      return;
    }

    let reviewStatus: 'PENDIENTE' | 'INCOMPLETA' | 'OBSERVADA' = 'PENDIENTE';
    let reviewComment = '';
    if (!isComplete) {
      reviewStatus = 'INCOMPLETA';
      const defaultIncomplete = `Candidatura incompleta (${totalCandidates}/${requiredCandidates} cargos cubiertos).`;
      reviewComment = (manualObs || defaultIncomplete).slice(0, 500);
    } else if (hasObservations) {
      reviewStatus = 'OBSERVADA';
      reviewComment = (
        manualObs || 'Candidatura con observaciones registradas en la carga.'
      ).slice(0, 500);
    }

    const movementName = String(
      body.movementName || 'Colorado Añeteté - Arnoldo Wiens Presidente 2028'
    ).slice(0, 120);
    const title = String(body.title || 'Candidatura').slice(0, 180);
    const moduleType = String(body.moduleType || 'NACIONAL_PRESIDENCIA');
    const listNumber = String(body.listNumber || '1').slice(0, 20);
    const departamento = String(body.departamento || '').slice(0, 60);
    const seccional = String(body.seccional || '').slice(0, 80);
    const changeNote = String(body.changeNote || (isUpdate ? 'Actualización de lista' : 'Carga inicial de lista')).slice(0, 300);

    const staffUids = await getAllStaffUids(client);
    let versionNumber = 1;
    let createdByUid = actor.uid;
    let createdByName = actor.displayName;
    let createdAt = nowIso;
    let reviewedByUid = '';
    let fiscalizacionJson: string | null = null;

    if (isUpdate) {
      const prevRes = await client.execute({
        sql: 'SELECT * FROM candidatures WHERE id = ? LIMIT 1',
        args: [candId],
      });
      if (prevRes.rows.length === 0) {
        res.status(404).json({ error: 'Candidatura no encontrada para actualizar.' });
        return;
      }
      const prev = mapCandidatureRow(prevRes.rows[0] as Record<string, unknown>);
      if (
        actor.role !== 'admin' &&
        prev.createdByUid !== actor.uid
      ) {
        res.status(403).json({ error: 'Solo el creador o un Administrador puede editar esta candidatura.' });
        return;
      }
      if (actor.role !== 'admin' && prev.reviewStatus === 'APROBADA') {
        res.status(403).json({ error: 'Una candidatura aprobada solo puede ser modificada por un Administrador.' });
        return;
      }
      versionNumber = prev.versionNumber + 1;
      createdByUid = prev.createdByUid;
      createdByName = prev.createdByName;
      createdAt = prev.createdAt;
      reviewedByUid = prev.reviewedByUid;
      fiscalizacionJson = prev.fiscalizacion ? JSON.stringify(prev.fiscalizacion) : null;
    }

    const authorizedUids = Array.from(new Set([...staffUids, createdByUid, actor.uid])).slice(0, 50);

    await client.execute({
      sql: `INSERT OR REPLACE INTO candidatures (
              id, module_type, title, movement_name, list_number, departamento, seccional,
              sublists_json, total_candidates, required_candidates, is_complete,
              review_status, review_comment, reviewed_by_uid, version_number,
              fiscalizacion_json, created_by_uid, created_by_name, authorized_uids_json,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        candId,
        moduleType,
        title,
        movementName,
        listNumber,
        departamento,
        seccional,
        JSON.stringify(sublists),
        totalCandidates,
        requiredCandidates,
        isComplete ? 1 : 0,
        reviewStatus,
        reviewComment,
        reviewedByUid,
        versionNumber,
        fiscalizacionJson,
        createdByUid,
        createdByName,
        JSON.stringify(authorizedUids),
        createdAt,
        nowIso,
      ],
    });

    const verId = makeId('ver');
    await client.execute({
      sql: `INSERT INTO list_versions (
              id, candidature_id, module_type, title, version_number, change_note,
              snapshot_sublists_json, total_candidates, created_by_uid, created_by_name,
              authorized_uids_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        verId,
        candId,
        moduleType,
        title,
        versionNumber,
        changeNote,
        JSON.stringify(sublists),
        totalCandidates,
        actor.uid,
        actor.displayName,
        JSON.stringify(authorizedUids),
        nowIso,
      ],
    });

    await writeAuditLog(
      client,
      actor,
      isUpdate ? 'UPDATE_CANDIDATURE' : 'CREATE_CANDIDATURE',
      'candidature',
      candId,
      `${isUpdate ? 'Actualización' : 'Carga'} de candidatura "${title}" (Lista ${listNumber}, v${versionNumber}, ${totalCandidates}/${requiredCandidates} cargos, estado ${reviewStatus}).`
    );

    await createNotificationsForStaff(
      client,
      authorizedUids,
      isUpdate ? `Candidatura actualizada (v${versionNumber})` : 'Nueva candidatura registrada',
      `${title} — Lista ${listNumber} (${reviewStatus}).`,
      'CONFIRMACION'
    );

    const savedRes = await client.execute({
      sql: 'SELECT * FROM candidatures WHERE id = ? LIMIT 1',
      args: [candId],
    });
    res.json({
      candidature: mapCandidatureRow(savedRes.rows[0] as Record<string, unknown>),
    });
  } catch (err) {
    handleApiError(res, err, 'Error guardando candidatura en Turso.');
  }
});

app.post('/api/candidatures/:id/review', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    const perms = getEffectivePermissions(actor);
    if (actor.role !== 'admin' && !(actor.role === 'revisor' && perms.modificacion)) {
      res.status(403).json({ error: 'No posee permisos para revisar candidaturas.' });
      return;
    }
    const candId = sanitizeId(String(req.params.id || ''), 'cand');
    const status = String(req.body?.status || '');
    const comment = String(req.body?.comment || '').trim().slice(0, 500);
    if (!['PENDIENTE', 'INCOMPLETA', 'OBSERVADA', 'APROBADA'].includes(status)) {
      res.status(400).json({ error: 'Estado de revisión inválido.' });
      return;
    }

    const client = await ensureSchema();
    const prevRes = await client.execute({
      sql: 'SELECT * FROM candidatures WHERE id = ? LIMIT 1',
      args: [candId],
    });
    if (prevRes.rows.length === 0) {
      res.status(404).json({ error: 'Candidatura no encontrada.' });
      return;
    }
    const prev = mapCandidatureRow(prevRes.rows[0] as Record<string, unknown>);
    if (status === 'APROBADA' && !prev.isComplete) {
      res.status(400).json({
        error: `No se puede aprobar una candidatura incompleta (${prev.totalCandidates}/${prev.requiredCandidates} cargos).`,
      });
      return;
    }
    if (actor.role !== 'admin' && prev.reviewStatus === 'APROBADA') {
      res.status(403).json({ error: 'Solo un Administrador puede cambiar una candidatura ya aprobada.' });
      return;
    }

    const nowIso = new Date().toISOString();
    await client.execute({
      sql: `UPDATE candidatures SET review_status = ?, review_comment = ?, reviewed_by_uid = ?, updated_at = ? WHERE id = ?`,
      args: [status, comment, actor.uid, nowIso, candId],
    });

    await writeAuditLog(
      client,
      actor,
      'REVIEW_CANDIDATURE',
      'candidature',
      candId,
      `Dictamen ${status} sobre "${prev.title}"${comment ? `: ${comment}` : '.'}`
    );

    await createNotificationsForStaff(
      client,
      [prev.createdByUid],
      `Dictamen ${status}: ${prev.title}`,
      comment || `Estado actualizado a ${status}.`,
      'REVISION'
    );

    res.json({ ok: true });
  } catch (err) {
    handleApiError(res, err, 'Error registrando dictamen en Turso.');
  }
});

app.post('/api/candidatures/:id/fiscalizacion', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    const perms = getEffectivePermissions(actor);
    if (actor.role !== 'admin' && !perms.alta && !perms.modificacion) {
      res.status(403).json({ error: 'No posee permisos para fiscalizar candidaturas.' });
      return;
    }
    const candId = sanitizeId(String(req.params.id || ''), 'cand');
    const client = await ensureSchema();
    const prevRes = await client.execute({
      sql: 'SELECT * FROM candidatures WHERE id = ? LIMIT 1',
      args: [candId],
    });
    if (prevRes.rows.length === 0) {
      res.status(404).json({ error: 'Candidatura no encontrada.' });
      return;
    }
    const prev = mapCandidatureRow(prevRes.rows[0] as Record<string, unknown>);
    if (
      actor.role !== 'admin' &&
      actor.role !== 'revisor' &&
      prev.createdByUid !== actor.uid &&
      !prev.authorizedUids.includes(actor.uid)
    ) {
      res.status(403).json({ error: 'Sin acceso para fiscalizar esta candidatura.' });
      return;
    }

    const nowIso = new Date().toISOString();
    const checklist = {
      pagoAportePartidario: Boolean(req.body?.pagoAportePartidario),
      fotocopiaCedula: Boolean(req.body?.fotocopiaCedula),
      fotoCarnet3x4: Boolean(req.body?.fotoCarnet3x4),
      aceptacionesTriplicado: Boolean(req.body?.aceptacionesTriplicado),
      autenticacionAceptaciones: Boolean(req.body?.autenticacionAceptaciones),
      observaciones: String(req.body?.observaciones || '').trim().slice(0, 400),
      fiscalizadoPorUid: actor.uid,
      fiscalizadoPorName: actor.displayName,
      updatedAtIso: nowIso,
    };

    await client.execute({
      sql: 'UPDATE candidatures SET fiscalizacion_json = ?, updated_at = ? WHERE id = ?',
      args: [JSON.stringify(checklist), nowIso, candId],
    });

    await writeAuditLog(
      client,
      actor,
      'UPDATE_FISCALIZACION',
      'candidature',
      candId,
      `Actualización de fiscalización documental para "${prev.title}".`
    );

    res.json({ fiscalizacion: checklist });
  } catch (err) {
    handleApiError(res, err, 'Error guardando fiscalización en Turso.');
  }
});

app.delete('/api/candidatures/:id', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    const perms = getEffectivePermissions(actor);
    if (actor.role !== 'admin' && !perms.baja) {
      res.status(403).json({ error: 'Su usuario no posee permiso de Baja para eliminar candidaturas.' });
      return;
    }
    const candId = sanitizeId(String(req.params.id || ''), 'cand');
    const client = await ensureSchema();
    const prevRes = await client.execute({
      sql: 'SELECT title FROM candidatures WHERE id = ? LIMIT 1',
      args: [candId],
    });
    const title = String(prevRes.rows[0]?.title || candId);

    await client.execute({
      sql: 'DELETE FROM candidature_documents WHERE candidature_id = ?',
      args: [candId],
    });
    await client.execute({
      sql: 'DELETE FROM candidatures WHERE id = ?',
      args: [candId],
    });

    await writeAuditLog(
      client,
      actor,
      'DELETE_CANDIDATURE',
      'candidature',
      candId,
      `Baja/eliminación de candidatura "${title}" en Turso.`
    );
    res.json({ ok: true });
  } catch (err) {
    handleApiError(res, err, 'Error eliminando candidatura en Turso.');
  }
});

app.get('/api/candidatures/:id/documents', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const candId = sanitizeId(String(req.params.id || ''), 'cand');
    const client = await ensureSchema();
    const docsRes = await client.execute({
      sql: 'SELECT * FROM candidature_documents WHERE candidature_id = ? ORDER BY created_at DESC',
      args: [candId],
    });
    res.json({
      documents: docsRes.rows.map((r) => ({
        id: String(r.id),
        candidatureId: String(r.candidature_id),
        docType: String(r.doc_type),
        fileName: String(r.file_name),
        mimeType: String(r.mime_type),
        sizeBytes: Number(r.size_bytes || 0),
        dataUrl: String(r.data_url),
        uploadedByUid: String(r.uploaded_by_uid),
        uploadedByName: String(r.uploaded_by_name),
        authorizedUids: JSON.parse(String(r.authorized_uids_json || '[]')),
        createdAt: String(r.created_at || ''),
      })),
    });
  } catch (err) {
    handleApiError(res, err, 'Error leyendo documentos de Turso.');
  }
});

app.post('/api/candidatures/:id/documents', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    const perms = getEffectivePermissions(actor);
    if (actor.role !== 'admin' && !perms.alta && !perms.modificacion) {
      res.status(403).json({ error: 'No posee permisos para adjuntar documentos.' });
      return;
    }
    const candId = sanitizeId(String(req.params.id || ''), 'cand');
    const client = await ensureSchema();
    const candRes = await client.execute({
      sql: 'SELECT * FROM candidatures WHERE id = ? LIMIT 1',
      args: [candId],
    });
    if (candRes.rows.length === 0) {
      res.status(404).json({ error: 'Candidatura no encontrada.' });
      return;
    }
    const cand = mapCandidatureRow(candRes.rows[0] as Record<string, unknown>);
    if (
      actor.role !== 'admin' &&
      actor.role !== 'revisor' &&
      cand.createdByUid !== actor.uid
    ) {
      res.status(403).json({ error: 'Sin permiso para adjuntar archivos a esta candidatura.' });
      return;
    }

    const dataUrl = String(req.body?.dataUrl || '');
    const sizeBytes = Number(req.body?.sizeBytes || 0);
    if (!dataUrl || dataUrl.length > 700000 || sizeBytes < 1 || sizeBytes > 700000) {
      res.status(400).json({ error: 'El archivo adjunto excede el límite permitido (500 KB / 700 KB codificado).' });
      return;
    }

    const docId = makeId('doc');
    const nowIso = new Date().toISOString();
    const docType = String(req.body?.docType || 'OTRO');
    const fileName = String(req.body?.fileName || 'documento.pdf').slice(0, 160);
    const mimeType = String(req.body?.mimeType || 'application/octet-stream').slice(0, 80);

    await client.execute({
      sql: `INSERT INTO candidature_documents (id, candidature_id, doc_type, file_name, mime_type, size_bytes, data_url, uploaded_by_uid, uploaded_by_name, authorized_uids_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        docId,
        candId,
        docType,
        fileName,
        mimeType,
        sizeBytes,
        dataUrl,
        actor.uid,
        actor.displayName,
        JSON.stringify(cand.authorizedUids),
        nowIso,
      ],
    });

    await writeAuditLog(
      client,
      actor,
      'UPLOAD_DOCUMENT',
      'candidature_document',
      docId,
      `Documento adjunto "${fileName}" (${docType}) en candidatura ${candId}.`
    );

    res.json({
      document: {
        id: docId,
        candidatureId: candId,
        docType,
        fileName,
        mimeType,
        sizeBytes,
        dataUrl,
        uploadedByUid: actor.uid,
        uploadedByName: actor.displayName,
        authorizedUids: cand.authorizedUids,
        createdAt: nowIso,
      },
    });
  } catch (err) {
    handleApiError(res, err, 'Error guardando documento en Turso.');
  }
});

app.delete('/api/candidatures/:id/documents/:docId', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    const perms = getEffectivePermissions(actor);
    const candId = sanitizeId(String(req.params.id || ''), 'cand');
    const docId = sanitizeId(String(req.params.docId || ''), 'doc');

    const client = await ensureSchema();
    const candRes = await client.execute({
      sql: 'SELECT created_by_uid, review_status FROM candidatures WHERE id = ? LIMIT 1',
      args: [candId],
    });
    const candRow = candRes.rows[0];
    const canDelete =
      actor.role === 'admin' ||
      perms.baja ||
      (actor.role === 'operador' &&
        perms.modificacion &&
        candRow &&
        String(candRow.created_by_uid) === actor.uid &&
        String(candRow.review_status) !== 'APROBADA');

    if (!canDelete) {
      res.status(403).json({ error: 'No posee permisos para eliminar este documento.' });
      return;
    }

    await client.execute({
      sql: 'DELETE FROM candidature_documents WHERE id = ? AND candidature_id = ?',
      args: [docId, candId],
    });

    await writeAuditLog(
      client,
      actor,
      'DELETE_DOCUMENT',
      'candidature_document',
      docId,
      `Eliminación de documento ${docId} de candidatura ${candId}.`
    );
    res.json({ ok: true });
  } catch (err) {
    handleApiError(res, err, 'Error eliminando documento en Turso.');
  }
});

// ---------- Users & Invitations (Admin only) ----------
app.get('/api/users', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    if (req.staffUser!.role !== 'admin') {
      res.status(403).json({ error: 'Acceso restringido a Administradores.' });
      return;
    }
    const client = await ensureSchema();
    const [uRes, iRes] = await Promise.all([
      client.execute('SELECT * FROM users ORDER BY email ASC'),
      client.execute('SELECT * FROM user_invitations ORDER BY email ASC'),
    ]);
    res.json({
      users: uRes.rows.map((r) => mapUserRow(r as Record<string, unknown>)),
      invitations: iRes.rows.map((r) => ({
        id: String(r.id),
        email: String(r.email),
        displayName: String(r.display_name),
        role: String(r.role),
        permissions: JSON.parse(String(r.permissions_json || '{}')),
        active: Number(r.active ?? 1) === 1,
        createdByUid: String(r.created_by_uid || ''),
        createdAt: String(r.created_at || ''),
        updatedAt: String(r.updated_at || ''),
      })),
    });
  } catch (err) {
    handleApiError(res, err, 'Error listando usuarios en Turso.');
  }
});

app.post('/api/users/invitations', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    if (actor.role !== 'admin') {
      res.status(403).json({ error: 'Solo un Administrador puede autorizar usuarios.' });
      return;
    }
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'Ingrese un correo electrónico válido.' });
      return;
    }
    const id = normalizeInviteId(email);
    const displayName = (String(req.body?.displayName || '').trim() || email).slice(0, 120);
    const roleRaw = String(req.body?.role || 'operador');
    const role: UserRole = roleRaw === 'admin' || roleRaw === 'revisor' ? roleRaw : 'operador';
    const permsInput = req.body?.permissions as Partial<UserPermissions> | undefined;
    const permissions: UserPermissions =
      role === 'admin'
        ? getDefaultPermissionsForRole('admin')
        : {
            alta: Boolean(permsInput?.alta),
            baja: Boolean(permsInput?.baja),
            modificacion: Boolean(permsInput?.modificacion),
          };
    const active = req.body?.active !== false;
    const nowIso = new Date().toISOString();

    const client = await ensureSchema();
    await client.execute({
      sql: `INSERT OR REPLACE INTO user_invitations (id, email, display_name, role, permissions_json, active, created_by_uid, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        email,
        displayName,
        role,
        JSON.stringify(permissions),
        active ? 1 : 0,
        actor.uid,
        nowIso,
        nowIso,
      ],
    });

    // Sync matching existing user
    await client.execute({
      sql: `UPDATE users SET role = ?, active = ?, permissions_json = ?, display_name = ?, updated_at = ?
            WHERE LOWER(email) = LOWER(?) AND uid != ?`,
      args: [role, active ? 1 : 0, JSON.stringify(permissions), displayName, nowIso, email, actor.uid],
    });

    await writeAuditLog(
      client,
      actor,
      'UPSERT_USER_INVITATION',
      'user_invitation',
      id,
      `Autorización ${role} (${active ? 'Activo' : 'Suspendido'}) para ${email}.`
    );

    res.json({
      invitation: {
        id,
        email,
        displayName,
        role,
        permissions,
        active,
        createdByUid: actor.uid,
      },
    });
  } catch (err) {
    handleApiError(res, err, 'Error guardando invitación en Turso.');
  }
});

app.delete('/api/users/invitations/:id', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    if (actor.role !== 'admin') {
      res.status(403).json({ error: 'Solo un Administrador puede eliminar autorizaciones.' });
      return;
    }
    const id = sanitizeId(String(req.params.id || ''), 'inv');
    const client = await ensureSchema();
    await client.execute({
      sql: 'DELETE FROM user_invitations WHERE id = ?',
      args: [id],
    });
    await writeAuditLog(
      client,
      actor,
      'DELETE_USER_INVITATION',
      'user_invitation',
      id,
      `Eliminación de autorización ${id}.`
    );
    res.json({ ok: true });
  } catch (err) {
    handleApiError(res, err, 'Error eliminando invitación en Turso.');
  }
});

app.put('/api/users/:uid', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    if (actor.role !== 'admin') {
      res.status(403).json({ error: 'Solo un Administrador puede modificar usuarios.' });
      return;
    }
    const uid = sanitizeId(String(req.params.uid || ''), 'usr');
    const roleRaw = String(req.body?.role || 'operador');
    const role: UserRole = roleRaw === 'admin' || roleRaw === 'revisor' ? roleRaw : 'operador';
    const active = req.body?.active !== false;
    const permsInput = req.body?.permissions as Partial<UserPermissions> | undefined;
    const permissions: UserPermissions =
      role === 'admin'
        ? getDefaultPermissionsForRole('admin')
        : {
            alta: Boolean(permsInput?.alta),
            baja: Boolean(permsInput?.baja),
            modificacion: Boolean(permsInput?.modificacion),
          };
    const displayName = req.body?.displayName ? String(req.body.displayName).trim().slice(0, 120) : null;
    const nowIso = new Date().toISOString();

    const client = await ensureSchema();
    if (displayName) {
      await client.execute({
        sql: 'UPDATE users SET role = ?, active = ?, permissions_json = ?, display_name = ?, updated_at = ? WHERE uid = ?',
        args: [role, active ? 1 : 0, JSON.stringify(permissions), displayName, nowIso, uid],
      });
    } else {
      await client.execute({
        sql: 'UPDATE users SET role = ?, active = ?, permissions_json = ?, updated_at = ? WHERE uid = ?',
        args: [role, active ? 1 : 0, JSON.stringify(permissions), nowIso, uid],
      });
    }

    await writeAuditLog(
      client,
      actor,
      'UPDATE_USER_ROLE',
      'user',
      uid,
      `Actualización de usuario ${uid}: rol ${role}, estado ${active ? 'Activo' : 'Suspendido'}.`
    );
    res.json({ ok: true });
  } catch (err) {
    handleApiError(res, err, 'Error actualizando usuario en Turso.');
  }
});

app.delete('/api/users/:uid', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    if (actor.role !== 'admin') {
      res.status(403).json({ error: 'Solo un Administrador puede eliminar usuarios.' });
      return;
    }
    const uid = sanitizeId(String(req.params.uid || ''), 'usr');
    if (uid === actor.uid) {
      res.status(400).json({ error: 'No puede eliminar su propio usuario.' });
      return;
    }
    const client = await ensureSchema();
    await client.execute({
      sql: 'DELETE FROM users WHERE uid = ?',
      args: [uid],
    });
    await writeAuditLog(
      client,
      actor,
      'DELETE_USER',
      'user',
      uid,
      `Eliminación de usuario ${uid}.`
    );
    res.json({ ok: true });
  } catch (err) {
    handleApiError(res, err, 'Error eliminando usuario en Turso.');
  }
});

// ---------- Notifications ----------
app.post('/api/notifications/:id/read', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    const id = sanitizeId(String(req.params.id || ''), 'notif');
    const client = await ensureSchema();
    if (actor.role === 'admin') {
      await client.execute({ sql: 'UPDATE notifications SET read = 1 WHERE id = ?', args: [id] });
    } else {
      await client.execute({
        sql: 'UPDATE notifications SET read = 1 WHERE id = ? AND target_uid = ?',
        args: [id, actor.uid],
      });
    }
    res.json({ ok: true });
  } catch (err) {
    handleApiError(res, err, 'Error actualizando notificación en Turso.');
  }
});

// ---------- Turso Backup & Import (Admin only) ----------
app.get('/api/migration/backup', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    if (actor.role !== 'admin') {
      res.status(403).json({ error: 'Solo un Administrador puede exportar respaldos.' });
      return;
    }
    const client = await ensureSchema();
    const [seatRes, padronRes, candRes, docsRes, verRes, invRes] = await Promise.all([
      client.execute("SELECT data_json FROM seat_parameters WHERE id = 'anr_2027' LIMIT 1"),
      client.execute(`SELECT ${padronSelectSql} FROM "${activePadronTable}" LIMIT 10000`),
      client.execute('SELECT * FROM candidatures'),
      client.execute('SELECT * FROM candidature_documents'),
      client.execute('SELECT * FROM list_versions'),
      client.execute('SELECT * FROM user_invitations'),
    ]);

    const docsByCand = new Map<string, unknown[]>();
    for (const r of docsRes.rows) {
      const cid = String(r.candidature_id);
      const arr = docsByCand.get(cid) || [];
      arr.push({
        id: String(r.id),
        candidatureId: cid,
        docType: String(r.doc_type),
        fileName: String(r.file_name),
        mimeType: String(r.mime_type),
        sizeBytes: Number(r.size_bytes || 0),
        dataUrl: String(r.data_url),
        uploadedByUid: String(r.uploaded_by_uid),
        uploadedByName: String(r.uploaded_by_name),
        authorizedUids: JSON.parse(String(r.authorized_uids_json || '[]')),
      });
      docsByCand.set(cid, arr);
    }

    const candidatures = candRes.rows.map((r) => {
      const mapped = mapCandidatureRow(r as Record<string, unknown>);
      return {
        ...mapped,
        documents: docsByCand.get(mapped.id) || [],
      };
    });

    res.json({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      sourceProjectId: 'turso',
      sourceDatabaseId: activePadronTable,
      seatParams: seatRes.rows[0]?.data_json ? JSON.parse(String(seatRes.rows[0].data_json)) : null,
      padronRecords: padronRes.rows.map((r) => mapPadronRow(r as Record<string, unknown>)),
      candidatures,
      listVersions: verRes.rows.map((r) => ({
        id: String(r.id),
        candidatureId: String(r.candidature_id),
        moduleType: String(r.module_type),
        title: String(r.title),
        versionNumber: Number(r.version_number || 1),
        changeNote: String(r.change_note || ''),
        snapshotSublists: JSON.parse(String(r.snapshot_sublists_json || '[]')),
        totalCandidates: Number(r.total_candidates || 0),
        createdByUid: String(r.created_by_uid),
        createdByName: String(r.created_by_name),
        authorizedUids: JSON.parse(String(r.authorized_uids_json || '[]')),
      })),
      userInvitations: invRes.rows.map((r) => ({
        id: String(r.id),
        email: String(r.email),
        displayName: String(r.display_name),
        role: String(r.role),
        permissions: JSON.parse(String(r.permissions_json || '{}')),
        active: Number(r.active ?? 1) === 1,
        createdByUid: String(r.created_by_uid || ''),
      })),
    });
  } catch (err) {
    handleApiError(res, err, 'Error exportando respaldo desde Turso.');
  }
});

app.post('/api/migration/import', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const actor = req.staffUser!;
    if (actor.role !== 'admin') {
      res.status(403).json({ error: 'Solo un Administrador puede importar respaldos.' });
      return;
    }
    const backup = (req.body || {}) as Record<string, unknown>;
    const client = await ensureSchema();
    const nowIso = new Date().toISOString();

    let hasSeatParams = false;
    if (backup.seatParams && typeof backup.seatParams === 'object') {
      const sp = { ...(backup.seatParams as Record<string, unknown>), id: 'anr_2027', updatedByUid: actor.uid, updatedAt: nowIso };
      await client.execute({
        sql: `INSERT OR REPLACE INTO seat_parameters (id, data_json, updated_by_uid, updated_at) VALUES ('anr_2027', ?, ?, ?)`,
        args: [JSON.stringify(sp), actor.uid, nowIso],
      });
      hasSeatParams = true;
    }

    let invitationsCount = 0;
    const invs = Array.isArray(backup.userInvitations) ? backup.userInvitations : [];
    for (const rawInv of invs) {
      if (!rawInv || typeof rawInv !== 'object') continue;
      const inv = rawInv as Record<string, unknown>;
      const email = String(inv.email || '').trim().toLowerCase();
      if (!email) continue;
      const id = normalizeInviteId(email);
      await client.execute({
        sql: `INSERT OR REPLACE INTO user_invitations (id, email, display_name, role, permissions_json, active, created_by_uid, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          id,
          email,
          String(inv.displayName || email).slice(0, 120),
          String(inv.role || 'operador'),
          JSON.stringify(inv.permissions || getDefaultPermissionsForRole('operador')),
          inv.active === false ? 0 : 1,
          actor.uid,
          nowIso,
          nowIso,
        ],
      });
      invitationsCount++;
    }

    // padron2026 en Turso es de solo lectura: no se modifica durante importación de respaldos
    const padronCount = 0;

    let candidaturesCount = 0;
    let documentsCount = 0;
    const rawCands = Array.isArray(backup.candidatures) ? backup.candidatures : [];
    for (const rawCand of rawCands) {
      if (!rawCand || typeof rawCand !== 'object') continue;
      const c = rawCand as Record<string, unknown>;
      const cid = sanitizeId(String(c.id || ''), 'cand');
      await client.execute({
        sql: `INSERT OR REPLACE INTO candidatures (
                id, module_type, title, movement_name, list_number, departamento, seccional,
                sublists_json, total_candidates, required_candidates, is_complete,
                review_status, review_comment, reviewed_by_uid, version_number,
                fiscalizacion_json, created_by_uid, created_by_name, authorized_uids_json,
                created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          cid,
          String(c.moduleType || 'NACIONAL_PRESIDENCIA'),
          String(c.title || 'Candidatura').slice(0, 180),
          String(c.movementName || 'Colorado Añeteté - Arnoldo Wiens Presidente 2028').slice(0, 120),
          String(c.listNumber || '1').slice(0, 20),
          String(c.departamento || '').slice(0, 60),
          String(c.seccional || '').slice(0, 80),
          JSON.stringify(c.sublists || []),
          Math.max(1, Number(c.totalCandidates || 1)),
          Math.max(1, Number(c.requiredCandidates || 1)),
          c.isComplete ? 1 : 0,
          String(c.reviewStatus || 'PENDIENTE'),
          String(c.reviewComment || '').slice(0, 500),
          String(c.reviewedByUid || ''),
          Math.max(1, Number(c.versionNumber || 1)),
          c.fiscalizacion ? JSON.stringify(c.fiscalizacion) : null,
          actor.uid,
          String(c.createdByName || actor.displayName).slice(0, 120),
          JSON.stringify([actor.uid]),
          nowIso,
          nowIso,
        ],
      });
      candidaturesCount++;

      const docs = Array.isArray(c.documents) ? c.documents : [];
      for (const rawDoc of docs) {
        if (!rawDoc || typeof rawDoc !== 'object') continue;
        const d = rawDoc as Record<string, unknown>;
        const did = sanitizeId(String(d.id || ''), 'doc');
        await client.execute({
          sql: `INSERT OR REPLACE INTO candidature_documents (id, candidature_id, doc_type, file_name, mime_type, size_bytes, data_url, uploaded_by_uid, uploaded_by_name, authorized_uids_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            did,
            cid,
            String(d.docType || 'OTRO'),
            String(d.fileName || 'documento.pdf').slice(0, 160),
            String(d.mimeType || 'application/octet-stream').slice(0, 80),
            Math.max(1, Number(d.sizeBytes || 1)),
            String(d.dataUrl || ''),
            actor.uid,
            String(d.uploadedByName || actor.displayName).slice(0, 120),
            JSON.stringify([actor.uid]),
            nowIso,
          ],
        });
        documentsCount++;
      }
    }

    let versionsCount = 0;
    const rawVers = Array.isArray(backup.listVersions) ? backup.listVersions : [];
    for (const rawVer of rawVers) {
      if (!rawVer || typeof rawVer !== 'object') continue;
      const v = rawVer as Record<string, unknown>;
      const vid = sanitizeId(String(v.id || ''), 'ver');
      await client.execute({
        sql: `INSERT OR REPLACE INTO list_versions (id, candidature_id, module_type, title, version_number, change_note, snapshot_sublists_json, total_candidates, created_by_uid, created_by_name, authorized_uids_json, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          vid,
          sanitizeId(String(v.candidatureId || ''), 'cand'),
          String(v.moduleType || 'NACIONAL_PRESIDENCIA'),
          String(v.title || 'Versión').slice(0, 180),
          Math.max(1, Number(v.versionNumber || 1)),
          String(v.changeNote || 'Versión migrada').slice(0, 300),
          JSON.stringify(v.snapshotSublists || []),
          Math.max(1, Number(v.totalCandidates || 1)),
          actor.uid,
          String(v.createdByName || actor.displayName).slice(0, 120),
          JSON.stringify([actor.uid]),
          nowIso,
        ],
      });
      versionsCount++;
    }

    await writeAuditLog(
      client,
      actor,
      'MIGRATE_TO_TURSO',
      'database',
      'turso',
      `Importación completa en Turso: ${padronCount} padrón, ${candidaturesCount} candidaturas, ${documentsCount} documentos.`
    );

    res.json({
      padronCount,
      candidaturesCount,
      documentsCount,
      versionsCount,
      invitationsCount,
      hasSeatParams,
    });
  } catch (err) {
    handleApiError(res, err, 'Error importando respaldo en Turso.');
  }
});

// ---------- Vite / Static Frontend ----------
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vitePkg = 'vite';
    const { createServer: createViteServer } = (await import(
      vitePkg
    )) as typeof import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
      plugins: [
        {
          name: 'disable-vite-client-hmr-ws',
          enforce: 'post',
          transform(code, id) {
            if (id.replace(/\\/g, '/').endsWith('vite/dist/client/client.mjs')) {
              return code
                .replace(
                  'transport.connect(createHMRHandler(handleMessage));',
                  '/* HMR WebSocket disabled in middlewareMode */'
                )
                .replace(
                  'setupForwardConsoleHandler(transport, forwardConsole);',
                  '/* console forward disabled */'
                );
            }
          },
        },
      ],
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(ROOT_DIR, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SICCE server running on http://0.0.0.0:${PORT}`);
  });
}

if (!process.env.VERCEL) {
  void startServer();
}

export default app;
