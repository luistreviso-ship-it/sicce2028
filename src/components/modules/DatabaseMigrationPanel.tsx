import React, { useState } from 'react';
import {
  AlertCircle,
  ArrowRightLeft,
  CheckCircle2,
  Database,
  Download,
  FileJson,
  Upload,
} from 'lucide-react';
import { PadronProgressInfo } from '../../services/firestoreService';
import {
  connectAndReadSourceFirebase,
  exportCurrentDatabaseBackup,
  importBackupToCurrentDatabase,
  MigrationSummary,
  parseSourceFirebaseConfig,
  SicceDatabaseBackup,
} from '../../services/migrationService';
import { PadronRecord, UserProfile } from '../../types/electoral';

interface DatabaseMigrationPanelProps {
  currentUser: UserProfile;
  staffUids: string[];
  padronCatalog: PadronRecord[];
  onMigrated: () => void;
}

export const DatabaseMigrationPanel: React.FC<DatabaseMigrationPanelProps> = ({
  currentUser,
  staffUids,
  padronCatalog,
  onMigrated,
}) => {
  const [sourceConfigText, setSourceConfigText] = useState('');
  const [sourceDbId, setSourceDbId] = useState('');
  const [stagedBackup, setStagedBackup] = useState<SicceDatabaseBackup | null>(null);
  const [stagedOriginLabel, setStagedOriginLabel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<PadronProgressInfo | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const countDocuments = (b: SicceDatabaseBackup) =>
    b.candidatures.reduce((acc, c) => acc + (Array.isArray(c.documents) ? c.documents.length : 0), 0);

  const handleExportBackup = async () => {
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const backup = await exportCurrentDatabaseBackup(
        'sicce-2028',
        '(default)',
        setProgress
      );
      const blob = new Blob([JSON.stringify(backup, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `SICCE_Respaldo_Firebase_${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      setNotice(
        `Respaldo descargado desde Firebase: ${backup.candidatures.length} candidatura(s), ${countDocuments(backup)} documento(s) y ${backup.userInvitations.length} invitación(es). (Padrón 2026 permanece en Turso solo lectura).`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'No se pudo exportar el respaldo.');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const handleUploadBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorMsg(null);
    setNotice(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as SicceDatabaseBackup;
      if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.padronRecords)) {
        throw new Error('El archivo JSON no corresponde a un respaldo válido de SICCE.');
      }
      setStagedBackup(parsed);
      setStagedOriginLabel(`Archivo: ${file.name} (${parsed.sourceProjectId || 'respaldo'})`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Archivo JSON inválido.');
    }
  };

  const handleReadSourceProject = async () => {
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const parsedCfg = parseSourceFirebaseConfig(sourceConfigText, sourceDbId);
      const { backup, signedInEmail } = await connectAndReadSourceFirebase(
        parsedCfg,
        setProgress
      );
      setStagedBackup(backup);
      setStagedOriginLabel(
        `Proyecto origen: ${parsedCfg.projectId} · Base: ${parsedCfg.firestoreDatabaseId || '(default)'} · Cuenta: ${signedInEmail}`
      );
      setNotice(
        `Lectura completada desde ${parsedCfg.projectId}. Revise el resumen abajo y presione "Copiar Todo a Esta Base" para finalizar.`
      );
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'No se pudo conectar o leer el proyecto Firebase de origen.'
      );
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const handleRunImport = async () => {
    if (!stagedBackup) return;
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const summary: MigrationSummary = await importBackupToCurrentDatabase(
        stagedBackup,
        currentUser,
        staffUids,
        padronCatalog,
        setProgress
      );
      setNotice(
        `Migración completada en Firebase Firestore: ${summary.candidaturesCount} candidatura(s), ${summary.documentsCount} documento(s), ${summary.versionsCount} versión(es) y ${summary.invitationsCount} usuario(s) pre-autorizado(s). (Padrón 2026 en Turso solo lectura).`
      );
      setStagedBackup(null);
      setStagedOriginLabel(null);
      onMigrated();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Ocurrió un error al escribir los datos migrados.'
      );
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Target Database Banner */}
      <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2.5 text-slate-700">
          <Database className="w-4 h-4 text-[#B91C1C] shrink-0" />
          <span>
            Escritura activa:{' '}
            <strong className="font-mono text-slate-900">Firebase Firestore</strong> · Padrón 2026:{' '}
            <strong className="font-mono text-slate-900">Turso (Solo lectura)</strong> ·
            Administrador: <strong className="font-mono text-slate-900">{currentUser.email}</strong>
          </span>
        </div>
      </div>

      {notice && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3 text-xs text-emerald-900 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {errorMsg && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-700 flex items-center gap-2 font-medium">
          <AlertCircle className="w-4 h-4 text-red-700 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {busy && progress && (
        <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 space-y-2">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-800">
            <span>{progress.phase}...</span>
            <span className="font-mono tabular-nums text-slate-600">
              {progress.completed} / {progress.total}
            </span>
          </div>
          <div className="w-full h-2 bg-slate-200 rounded-full overflow-hidden">
            <div
              className="h-full bg-[#B91C1C] transition-all duration-150"
              style={{
                width: `${
                  progress.total > 0
                    ? Math.min(100, Math.round((progress.completed / progress.total) * 100))
                    : 0
                }%`,
              }}
            />
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Direct Cross-Project Migration */}
        <div className="border border-slate-200 rounded-lg p-4 space-y-3 bg-white">
          <div className="flex items-center gap-2">
            <ArrowRightLeft className="w-4 h-4 text-[#B91C1C]" />
            <h3 className="text-sm font-bold text-slate-900">
              Migrar desde otro Proyecto Firebase
            </h3>
          </div>
          <p className="text-xs text-slate-600">
            Pegue el bloque <span className="font-mono">firebaseConfig</span> del proyecto origen (con
            su <span className="font-mono">firestoreDatabaseId</span> si no es{' '}
            <span className="font-mono">(default)</span>), inicie sesión con la cuenta propietaria de
            origen y copie todo hacia esta base.
          </p>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Configuración Firebase Origen (JSON o const firebaseConfig)
            </label>
            <textarea
              rows={5}
              disabled={busy}
              value={sourceConfigText}
              onChange={(e) => setSourceConfigText(e.target.value)}
              placeholder='{"projectId": "...", "apiKey": "...", "authDomain": "...", "appId": "...", "firestoreDatabaseId": "..."}'
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono text-slate-900 bg-white focus:border-[#B91C1C] focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Database ID Origen (opcional)
              </label>
              <input
                type="text"
                disabled={busy}
                value={sourceDbId}
                onChange={(e) => setSourceDbId(e.target.value)}
                placeholder="(default) o ai-studio-..."
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono text-slate-900 bg-white"
              />
            </div>

            <button
              type="button"
              disabled={busy || !sourceConfigText.trim()}
              onClick={() => void handleReadSourceProject()}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 bg-slate-900 text-white text-xs font-semibold rounded-lg hover:bg-slate-800 disabled:opacity-45 cursor-pointer whitespace-nowrap"
            >
              <ArrowRightLeft className="w-3.5 h-3.5" />
              {busy ? 'Procesando...' : 'Conectar y Leer Origen'}
            </button>
          </div>
        </div>

        {/* JSON Export / Import */}
        <div className="border border-slate-200 rounded-lg p-4 space-y-3 bg-white flex flex-col justify-between">
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <FileJson className="w-4 h-4 text-[#B91C1C]" />
              <h3 className="text-sm font-bold text-slate-900">
                Respaldo Completo en Archivo (.json)
              </h3>
            </div>
            <p className="text-xs text-slate-600">
              Exporte todas las colecciones (parámetros, PadronANR, candidaturas, documentos de
              respaldo, versiones y usuarios pre-autorizados) o restaure desde un respaldo previo.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 pt-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleExportBackup()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 border border-slate-300 bg-white text-slate-800 text-xs font-semibold rounded-lg hover:bg-slate-50 disabled:opacity-45 cursor-pointer whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              Exportar Respaldo (.json)
            </button>

            <label className="inline-flex items-center gap-1.5 px-3.5 py-2 border border-slate-300 bg-slate-50 text-slate-800 text-xs font-semibold rounded-lg hover:bg-slate-100 cursor-pointer whitespace-nowrap">
              <Upload className="w-3.5 h-3.5" />
              Cargar Archivo (.json)
              <input
                type="file"
                accept=".json,application/json"
                disabled={busy}
                onChange={(e) => void handleUploadBackupFile(e)}
                className="hidden"
              />
            </label>
          </div>
        </div>
      </div>

      {/* Staged Migration Preview & Confirmation */}
      {stagedBackup && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-xs font-bold text-amber-950">
                Datos listos para migrar a Firebase Firestore (sin modificar Turso)
              </p>
              {stagedOriginLabel && (
                <p className="text-xs text-amber-900 mt-0.5 font-mono">{stagedOriginLabel}</p>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setStagedBackup(null);
                  setStagedOriginLabel(null);
                }}
                className="px-3 py-1.5 border border-amber-300 bg-white text-amber-900 text-xs font-semibold rounded-lg cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRunImport()}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-[#B91C1C] text-white text-xs font-semibold rounded-lg hover:bg-[#991B1B] disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                <Database className="w-3.5 h-3.5" />
                {busy ? 'Migrando...' : 'Copiar Todo a Esta Base'}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 text-xs">
            <div className="bg-white border border-amber-200 rounded p-2">
              <p className="text-[10px] text-slate-500 uppercase font-semibold">Parámetros</p>
              <p className="font-bold text-slate-900 mt-0.5">
                {stagedBackup.seatParams ? 'Incluidos' : 'No'}
              </p>
            </div>
            <div className="bg-white border border-amber-200 rounded p-2">
              <p className="text-[10px] text-slate-500 uppercase font-semibold">PadronANR</p>
              <p className="font-bold text-slate-900 tabular-nums mt-0.5">
                {stagedBackup.padronRecords.length.toLocaleString()}
              </p>
            </div>
            <div className="bg-white border border-amber-200 rounded p-2">
              <p className="text-[10px] text-slate-500 uppercase font-semibold">Candidaturas</p>
              <p className="font-bold text-slate-900 tabular-nums mt-0.5">
                {stagedBackup.candidatures.length}
              </p>
            </div>
            <div className="bg-white border border-amber-200 rounded p-2">
              <p className="text-[10px] text-slate-500 uppercase font-semibold">Documentos</p>
              <p className="font-bold text-slate-900 tabular-nums mt-0.5">
                {countDocuments(stagedBackup)}
              </p>
            </div>
            <div className="bg-white border border-amber-200 rounded p-2">
              <p className="text-[10px] text-slate-500 uppercase font-semibold">Versiones</p>
              <p className="font-bold text-slate-900 tabular-nums mt-0.5">
                {stagedBackup.listVersions.length}
              </p>
            </div>
            <div className="bg-white border border-amber-200 rounded p-2">
              <p className="text-[10px] text-slate-500 uppercase font-semibold">Invitaciones</p>
              <p className="font-bold text-slate-900 tabular-nums mt-0.5">
                {stagedBackup.userInvitations.length}
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
