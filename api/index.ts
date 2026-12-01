import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { createClient, type Client, type InValue } from '@libsql/client/http';
import express, { type NextFunction, type Request, type Response } from 'express';

interface FirebaseAppletConfig {
  projectId?: string;
}

function getFirebaseProjectId(): string {
  const candidates = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
    path.resolve(process.cwd(), '..', 'firebase-applet-config.json'),
  ];
  for (const cfgPath of candidates) {
    try {
      if (fs.existsSync(cfgPath)) {
        const raw = fs.readFileSync(cfgPath, 'utf8');
        const parsed = JSON.parse(raw) as FirebaseAppletConfig;
        const id = String(parsed.projectId || '').trim();
        if (id) return id;
      }
    } catch {
      // Try next candidate
    }
  }
  return (
    String(
      process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || ''
    ).trim() || 'sicce-2028'
  );
}

const BOOTSTRAPPED_ADMIN_EMAILS = new Set([
  'fcinmobiliariapy@gmail.com',
  'luistreviso@gmail.com',
]);

interface AuthedRequest extends Request {
  authUser?: {
    uid: string;
    email: string;
    displayName: string;
    emailVerified: boolean;
  };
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
    if (Object.keys(cachedCerts).length > 0) {
      return cachedCerts;
    }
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

// ---------- Turso HTTP Client & Padrón 2026 Read-Write Schema ----------
let tursoClient: Client | null = null;
let tursoConfiguredUrl = '';
let schemaPromise: Promise<void> | null = null;
let padronTableAvailable = false;
let activePadronTable = 'padron2026';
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

const NON_PADRON_TABLES = new Set([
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
  if (!padronTableAvailable) return 0;
  if (!forceRefresh && cachedPadronTotal !== null) {
    return cachedPadronTotal;
  }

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
    // sqlite_stat1 may not exist; fall back to O(1) MAX(rowid)
  }

  try {
    const maxRes = await client.execute(
      `SELECT COALESCE(MAX(rowid), 0) AS cnt FROM "${activePadronTable}"`
    );
    const maxRowId = Number(maxRes.rows[0]?.cnt ?? 0);
    if (Number.isFinite(maxRowId) && maxRowId >= 0) {
      cachedPadronTotal = maxRowId;
      return cachedPadronTotal;
    }
  } catch {
    // Table might be WITHOUT ROWID; fall back to static total
  }

  cachedPadronTotal = STATIC_PADRON_TOTAL;
  return cachedPadronTotal;
}

function cleanEnvVar(raw?: string): string {
  return String(raw || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
}

function getTursoClient(): Client {
  const url = cleanEnvVar(process.env.TURSO_DATABASE_URL);
  const authToken = cleanEnvVar(process.env.TURSO_AUTH_TOKEN);
  if (!url) {
    const err = new Error(
      'Turso no está configurado. Defina TURSO_DATABASE_URL y TURSO_AUTH_TOKEN en las variables de entorno.'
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

async function ensurePadronSchema(): Promise<Client> {
  const client = getTursoClient();
  if (!schemaPromise) {
    schemaPromise = (async () => {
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
          !NON_PADRON_TABLES.has(name.toLowerCase()) &&
          !orderedCandidates.includes(name)
        ) {
          orderedCandidates.push(name);
        }
      }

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
        padronTableAvailable = true;
        activePadronTable = chosen.name;
        padronColMap = chosen.colMap;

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

        const isNumericAffinity = (sampleType: string, declaredType: string) => {
          if (sampleType === 'integer' || sampleType === 'real') return true;
          if (sampleType === 'text') return false;
          if (/INT|NUM|REAL|DEC/i.test(declaredType)) return true;
          if (/CHAR|CLOB|TEXT/i.test(declaredType)) return false;
          return true;
        };

        padronCedIsNumeric = isNumericAffinity(sampleCedType, declaredCedType);
        padronSecIsNumeric = isNumericAffinity(sampleSecType, declaredSecType);
      } else {
        // Initialize padron2026 read-write table if database has no padron table yet
        padronTableAvailable = true;
        activePadronTable = 'padron2026';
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
            n_partido TEXT NOT NULL DEFAULT 'ANR',
            sexo TEXT NOT NULL DEFAULT ''
          )
        `);
        await client.execute(
          `CREATE INDEX IF NOT EXISTS idx_padron2026_seccional ON "padron2026"(codigo_sec)`
        );
        padronColMap = new Map<string, string>(
          PADRON_CANONICAL_FIELDS.map((f) => [f, f] as [string, string])
        );
      }

      padronSelectSql = PADRON_CANONICAL_FIELDS.map((field) => {
        const actual = padronColMap.get(field);
        return actual && isValidSqlIdentifier(actual)
          ? `"${actual}" AS ${field}`
          : `'' AS ${field}`;
      }).join(', ');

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

      await getPadronTotalCount(client, true);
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

// ---------- Express API App ----------
export const apiApp = express();
apiApp.use(express.json({ limit: '1mb' }));
apiApp.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  next();
});
apiApp.get('/favicon.ico', (_req: Request, res: Response) => {
  res.status(204).end();
});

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
    req.authUser = await verifyFirebaseIdToken(token);
    next();
  } catch (err) {
    const typed = err as Error & { code?: string; statusCode?: number };
    const status = typed.statusCode || 401;
    res.status(status).json({
      code: typed.code || 'AUTH_ERROR',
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

apiApp.get('/api/health', async (_req: Request, res: Response) => {
  const tursoConfigured = Boolean(cleanEnvVar(process.env.TURSO_DATABASE_URL));
  if (!tursoConfigured) {
    res.json({
      ok: true,
      mode: 'hybrid-firebase-turso-padron-readwrite',
      tursoConfigured: false,
      projectId: getFirebaseProjectId(),
    });
    return;
  }
  try {
    const client = await ensurePadronSchema();
    const totalCount = await getPadronTotalCount(client);
    res.json({
      ok: true,
      mode: 'hybrid-firebase-turso-padron-readwrite',
      tursoConfigured: true,
      padronReadOnly: false,
      padronAvailable: padronTableAvailable,
      projectId: getFirebaseProjectId(),
      padronTable: activePadronTable,
      padronCount: totalCount,
    });
  } catch (err) {
    handleApiError(res, err, 'Error verificando conexión con Turso.');
  }
});

apiApp.post('/api/auth/session', requireAuth, (req: AuthedRequest, res: Response) => {
  const authUser = req.authUser!;
  const isAdmin = BOOTSTRAPPED_ADMIN_EMAILS.has(authUser.email.toLowerCase());
  res.json({
    user: {
      uid: authUser.uid,
      email: authUser.email,
      displayName: authUser.displayName,
      role: isAdmin ? 'admin' : 'operador',
      active: true,
      permissions: isAdmin
        ? { alta: true, baja: true, modificacion: true }
        : { alta: true, baja: false, modificacion: true },
    },
  });
});

// ---------- Padron2026 Read-Write Routes (Turso HTTP, indexed by idx_cedula & idx_padron_seccional) ----------
apiApp.get('/api/padron/stats', requireAuth, async (_req: AuthedRequest, res: Response) => {
  try {
    const client = await ensurePadronSchema();
    const departments = deptNamesCache.length > 0 ? deptNamesCache : STATIC_DEPARTAMENTOS;
    if (!padronTableAvailable) {
      res.json({
        totalCount: 0,
        departments,
        sampleRecords: [],
        tableName: activePadronTable,
      });
      return;
    }

    const [totalCount, sampleRes] = await Promise.all([
      getPadronTotalCount(client),
      client
        .execute(`SELECT ${padronSelectSql} FROM "${activePadronTable}" LIMIT 25`)
        .catch(() => ({ rows: [] as Record<string, unknown>[] })),
    ]);
    res.json({
      totalCount,
      departments,
      sampleRecords: sampleRes.rows.map((r) => mapPadronRow(r as Record<string, unknown>)),
      tableName: activePadronTable,
    });
  } catch (err) {
    handleApiError(res, err, 'Error consultando estadísticas del padrón en Turso.');
  }
});

apiApp.get('/api/padron/lookup', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const client = await ensurePadronSchema();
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
    handleApiError(res, err, 'Error buscando por índice de cédula en Turso.');
  }
});

apiApp.post('/api/padron/lookup-batch', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const rawCedulas = Array.isArray(req.body?.cedulas) ? req.body.cedulas.slice(0, 500) : [];
    if (rawCedulas.length === 0) {
      res.json({ records: [] });
      return;
    }

    const client = await ensurePadronSchema();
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
    handleApiError(res, err, 'Error consultando lote de cédulas en Turso.');
  }
});

apiApp.get('/api/padron/search', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const q = String(req.query.q || '');
    const departamento = String(req.query.departamento || 'TODOS').trim();
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize || 25) || 25));

    const client = await ensurePadronSchema();
    const cedParam = toPadronCedulaParam(q);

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
    handleApiError(res, err, 'Error buscando por índice de cédula en Turso.');
  }
});

apiApp.get('/api/padron/eligible', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const departamento = String(req.query.departamento || '').trim();
    const seccional = String(req.query.seccional || '').trim();
    const limit = Math.min(250, Math.max(1, Number(req.query.limit || 100) || 100));

    const client = await ensurePadronSchema();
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

// Read-Write endpoint for Padron2026 in Turso (Admin only, strictly parameterized)
apiApp.post('/api/padron/upsert', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const authUser = req.authUser!;
    if (!BOOTSTRAPPED_ADMIN_EMAILS.has(authUser.email.toLowerCase())) {
      res.status(403).json({
        error: 'Solo un Administrador autorizado puede escribir en la tabla padron2026 de Turso.',
      });
      return;
    }

    const client = await ensurePadronSchema();
    const body = (req.body || {}) as Record<string, unknown>;
    const cedParam = toPadronCedulaParam(String(body.numero_ced || ''));
    if (cedParam === null) {
      res.status(400).json({ error: 'Ingrese un número de cédula numérico válido.' });
      return;
    }

    const cedExpr = getPadronColExpr('numero_ced');
    if (!cedExpr) {
      res.status(500).json({ error: 'Columna numero_ced no disponible en tabla de padrón.' });
      return;
    }

    const writablePairs: Array<{ colExpr: string; value: InValue }> = [];
    const setField = (canonical: string, rawVal: unknown) => {
      const expr = getPadronColExpr(canonical);
      if (expr && rawVal !== undefined) {
        writablePairs.push({ colExpr: expr, value: String(rawVal).trim().slice(0, 120) });
      }
    };

    const secExpr = getPadronColExpr('codigo_sec');
    if (secExpr && body.codigo_sec !== undefined) {
      const secVal = toPadronSeccionalParam(String(body.codigo_sec));
      if (secVal !== null) writablePairs.push({ colExpr: secExpr, value: secVal });
    }
    setField('cod_dpto', body.cod_dpto);
    setField('desc_dep', body.desc_dep);
    setField('cod_dist', body.cod_dist);
    setField('desc_dis', body.desc_dis);
    setField('apellido', body.apellido);
    setField('nombre', body.nombre);
    setField('fecha_naci', body.fecha_naci);
    setField('fecha_afil', body.fecha_afil);
    setField('n_partido', body.n_partido);
    setField('sexo', body.sexo);

    const existing = await client.execute({
      sql: `SELECT 1 FROM "${activePadronTable}" WHERE ${cedExpr} = ? LIMIT 1`,
      args: [cedParam],
    });

    if (existing.rows.length > 0) {
      if (writablePairs.length > 0) {
        const assignments = writablePairs.map((p) => `${p.colExpr} = ?`).join(', ');
        await client.execute({
          sql: `UPDATE "${activePadronTable}" SET ${assignments} WHERE ${cedExpr} = ?`,
          args: [...writablePairs.map((p) => p.value), cedParam],
        });
      }
    } else {
      const cols = [cedExpr, ...writablePairs.map((p) => p.colExpr)].join(', ');
      const placeholders = [cedParam, ...writablePairs.map((p) => p.value)]
        .map(() => '?')
        .join(', ');
      await client.execute({
        sql: `INSERT INTO "${activePadronTable}" (${cols}) VALUES (${placeholders})`,
        args: [cedParam, ...writablePairs.map((p) => p.value)],
      });
      cachedPadronTotal = null;
    }

    const updated = await client.execute({
      sql: `SELECT ${padronSelectSql} FROM "${activePadronTable}" WHERE ${cedExpr} = ? LIMIT 1`,
      args: [cedParam],
    });

    res.json({
      record: updated.rows[0]
        ? mapPadronRow(updated.rows[0] as Record<string, unknown>)
        : null,
      tableName: activePadronTable,
    });
  } catch (err) {
    handleApiError(res, err, 'Error escribiendo registro en Turso.');
  }
});

apiApp.all('/api/*', (_req: Request, res: Response) => {
  res.status(404).json({
    error: 'Ruta API no disponible.',
  });
});

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    return apiApp(req as Parameters<typeof apiApp>[0], res as Parameters<typeof apiApp>[1]);
  } catch (err) {
    console.error('Error en función Vercel /api/index:', err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        code: 'SERVER_ERROR',
        error: err instanceof Error ? err.message : 'Error interno del servidor.',
      })
    );
  }
}
