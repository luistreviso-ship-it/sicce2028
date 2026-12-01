import React, { useEffect, useMemo, useState } from 'react';
import {
  Search,
  AlertCircle,
  UserCheck,
  Database,
} from 'lucide-react';
import { SECCIONALES_ANR_2026 } from '../../data/seccionalesCatalog';
import {
  lookupPadronByCedula,
  searchPadronInTurso,
} from '../../services/firestoreService';
import { PadronRecord } from '../../types/electoral';
import {
  calculateCompletedYears,
  parseElectoralDate,
} from '../../utils/validation';

interface PadronViewProps {
  padronCatalog: PadronRecord[];
  padronTotalCount?: number;
}

function formatComputedAge(fechaNaci?: string): string {
  const birthDate = parseElectoralDate(fechaNaci);
  if (!birthDate) return 'Sin fecha válida';
  const now = new Date();
  const completed = calculateCompletedYears(birthDate, now);
  const yearDiff = now.getFullYear() - birthDate.getFullYear();
  if (completed === yearDiff) {
    return `${completed} años`;
  }
  return `${completed} años (${now.getFullYear()} - ${birthDate.getFullYear()} = ${yearDiff})`;
}

export const PadronView: React.FC<PadronViewProps> = ({
  padronCatalog,
  padronTotalCount,
}) => {
  const effectiveTotal = padronTotalCount ?? padronCatalog.length;

  const [consultQuery, setConsultQuery] = useState('');
  const [consultDropdownOpen, setConsultDropdownOpen] = useState(false);
  const [remoteConsultSuggestions, setRemoteConsultSuggestions] = useState<PadronRecord[]>([]);
  const [consultResult, setConsultResult] = useState<PadronRecord | null>(
    padronCatalog[0] || null
  );
  const [consultNotFound, setConsultNotFound] = useState<string | null>(null);
  const [consultingDb, setConsultingDb] = useState(false);

  useEffect(() => {
    if (!consultResult && !consultNotFound && padronCatalog.length > 0) {
      setConsultResult(padronCatalog[0]);
    }
  }, [padronCatalog, consultResult, consultNotFound]);

  // Live Turso search for Form Consultation autocomplete dropdown (indexed numeric numero_ced)
  useEffect(() => {
    const clean = consultQuery.replace(/\D/g, '').trim();
    if (!consultDropdownOpen || clean.length < 4) {
      setRemoteConsultSuggestions([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void searchPadronInTurso({ q: clean, pageSize: 8 })
        .then((res) => {
          if (!cancelled) setRemoteConsultSuggestions(res.records);
        })
        .catch(() => {
          if (!cancelled) setRemoteConsultSuggestions([]);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [consultQuery, consultDropdownOpen]);

  const padronByCed = useMemo(() => {
    const map = new Map<string, PadronRecord>();
    for (const r of padronCatalog) {
      if (r.numero_ced) map.set(r.numero_ced, r);
    }
    return map;
  }, [padronCatalog]);

  const consultSuggestions = useMemo(() => {
    const q = consultQuery.replace(/\D/g, '').trim();
    if (!q) return [];
    const merged = new Map<string, PadronRecord>();
    for (const r of remoteConsultSuggestions) {
      if (r.numero_ced) merged.set(r.numero_ced, r);
    }
    for (const r of padronCatalog) {
      if (merged.size >= 8) break;
      if ((r.numero_ced || '').includes(q)) {
        if (!merged.has(r.numero_ced)) merged.set(r.numero_ced, r);
      }
    }
    return Array.from(merged.values()).slice(0, 8);
  }, [consultQuery, padronCatalog, remoteConsultSuggestions]);

  const matchedSeccionalInfo = useMemo(() => {
    if (!consultResult) return null;
    return (
      SECCIONALES_ANR_2026.find(
        (s) =>
          s.codDepto === consultResult.cod_dpto &&
          Number(s.nroSeccional) === Number(consultResult.codigo_sec)
      ) ||
      SECCIONALES_ANR_2026.find(
        (s) =>
          s.departamento.toLowerCase() === consultResult.desc_dep.toLowerCase() &&
          Number(s.nroSeccional) === Number(consultResult.codigo_sec)
      ) ||
      null
    );
  }, [consultResult]);

  const computedAgeText = useMemo(() => {
    if (!consultResult) return '';
    return formatComputedAge(consultResult.fecha_naci);
  }, [consultResult]);

  const handleSelectConsultRecord = (rec: PadronRecord) => {
    setConsultResult(rec);
    setConsultQuery(rec.numero_ced);
    setConsultDropdownOpen(false);
    setConsultNotFound(null);
  };

  const handleConsultSearch = async () => {
    const clean = consultQuery.replace(/\D/g, '').trim();
    if (!clean) {
      setConsultNotFound('Ingrese un numero_ced numérico para consultar en padron2026.');
      return;
    }
    setConsultNotFound(null);
    setConsultDropdownOpen(false);
    setConsultingDb(true);

    try {
      const dbRec = await lookupPadronByCedula(clean);
      if (dbRec) {
        handleSelectConsultRecord(dbRec);
        return;
      }

      const searchRes = await searchPadronInTurso({ q: clean, pageSize: 1 });
      if (searchRes.records.length > 0) {
        handleSelectConsultRecord(searchRes.records[0]);
        return;
      }

      const localFallback = padronByCed.get(clean);
      if (localFallback) {
        handleSelectConsultRecord(localFallback);
        return;
      }

      setConsultResult(null);
      setConsultNotFound(
        `No existe ningún registro coincidente con numero_ced "${clean}" en la base padron2026 de Turso.`
      );
    } catch (err) {
      setConsultNotFound(
        err instanceof Error ? err.message : 'Error consultando padron2026 en Turso.'
      );
    } finally {
      setConsultingDb(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              Consulta de Padrón Electoral padron2026 (Turso)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
              {effectiveTotal.toLocaleString('es-PY')} registros en Turso · Lectura y escritura · Índice de búsqueda:{' '}
              <span className="font-mono font-semibold text-slate-700">numero_ced</span>
            </p>
          </div>

          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-100 border border-slate-200 rounded-lg text-xs font-semibold text-slate-700">
            <Database className="w-3.5 h-3.5 text-[#B91C1C]" />
            Consulta en Formulario (Lectura y Escritura)
          </span>
        </div>

        {/* Search Box for Form Consultation */}
        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
          <label className="block text-xs font-bold text-slate-800">
            Consultar en padron2026 por índice numérico <span className="font-mono text-[#B91C1C]">numero_ced</span> y desplegar en formulario
          </label>
          <div className="relative flex flex-wrap gap-2">
            <div className="relative flex-1 min-w-[240px]">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                value={consultQuery}
                onChange={(e) => {
                  const numericOnly = e.target.value.replace(/\D/g, '');
                  setConsultQuery(numericOnly);
                  setConsultDropdownOpen(true);
                  setConsultNotFound(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleConsultSearch();
                  }
                }}
                placeholder="Ingrese numero_ced numérico (ej: 3825722)..."
                className="w-full pl-9 pr-3 py-2.5 bg-white border border-slate-300 rounded-lg text-sm font-mono tabular-nums text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#B91C1C]/20 focus:border-[#B91C1C]"
              />

              {consultDropdownOpen && consultSuggestions.length > 0 && (
                <div className="absolute z-30 left-0 right-0 mt-1 bg-white border border-slate-200 rounded-lg shadow-lg max-h-64 overflow-y-auto divide-y divide-slate-100">
                  {consultSuggestions.map((rec) => (
                    <button
                      key={rec.numero_ced}
                      type="button"
                      onClick={() => handleSelectConsultRecord(rec)}
                      className="w-full text-left px-3.5 py-2.5 hover:bg-slate-50 flex items-center justify-between gap-3 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-slate-900 truncate">
                          {rec.apellido}, {rec.nombre}
                        </p>
                        <p className="text-xs text-slate-500 truncate">
                          {rec.cod_dpto} {rec.desc_dep} · {rec.cod_dist} {rec.desc_dis} · Sec. {rec.codigo_sec}
                        </p>
                      </div>
                      <span className="font-mono text-xs font-bold text-slate-800 shrink-0 tabular-nums">
                        {rec.numero_ced}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              disabled={consultingDb}
              onClick={() => void handleConsultSearch()}
              className="px-4 py-2.5 bg-[#B91C1C] text-white text-xs font-semibold rounded-lg hover:bg-[#991B1B] cursor-pointer whitespace-nowrap shrink-0"
            >
              {consultingDb ? 'Consultando...' : 'Consultar Ficha'}
            </button>
          </div>

          {consultNotFound && (
            <div className="flex items-center gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{consultNotFound}</span>
            </div>
          )}
        </div>

        {/* Read-only Detailed Consultation Form */}
        {consultResult ? (
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-red-50 border border-red-100 flex items-center justify-center text-[#B91C1C]">
                  <UserCheck className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900">
                    {consultResult.apellido}, {consultResult.nombre}
                  </h3>
                  <p className="text-xs font-mono text-slate-500 tabular-nums">
                    numero_ced: {consultResult.numero_ced} · padron2026 (Turso)
                  </p>
                </div>
              </div>
            </div>

            {/* Section 1: Datos Personales, Edad Calculada, Sexo y Partido */}
            <div className="space-y-3">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                1. Identificación, Edad Calculada y Afiliación
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    numero_ced (Cédula)
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={consultResult.numero_ced}
                    className="w-full px-3 py-2 bg-slate-100 border border-slate-200 rounded-lg text-sm font-mono font-bold text-slate-900 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    apellido
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={consultResult.apellido}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm font-semibold text-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    nombre
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={consultResult.nombre}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm font-semibold text-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    sexo
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={consultResult.sexo || 'Sin registro'}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm font-mono text-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    fecha_naci (Nacimiento)
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={consultResult.fecha_naci || 'Sin registro'}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm font-mono tabular-nums text-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    edad (Fecha actual - fecha_nac)
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={computedAgeText}
                    className="w-full px-3 py-2 bg-red-50/50 border border-red-200 rounded-lg text-sm font-mono font-bold tabular-nums text-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    n_partido
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={consultResult.n_partido || 'Sin registro'}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm font-semibold text-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    fecha_afil (Afiliación)
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={consultResult.fecha_afil || 'Sin registro'}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm font-mono tabular-nums text-slate-900"
                  />
                </div>
              </div>
            </div>

            {/* Section 2: Jurisdicción Electoral */}
            <div className="space-y-3 pt-2 border-t border-slate-100">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                2. Jurisdicción Electoral y Seccional ANR
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    cod_dpto
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={consultResult.cod_dpto}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm font-mono tabular-nums text-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    desc_dep (Departamento)
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={consultResult.desc_dep}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm font-medium text-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    cod_dist
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={consultResult.cod_dist}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm font-mono tabular-nums text-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    desc_dis (Distrito)
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={consultResult.desc_dis}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm font-medium text-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    codigo_sec (Seccional)
                  </label>
                  <input
                    type="text"
                    readOnly
                    value={consultResult.codigo_sec}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm font-mono tabular-nums text-slate-900"
                  />
                </div>
              </div>

              {matchedSeccionalInfo && (
                <div className="bg-slate-50 border border-slate-200 rounded-lg px-4 py-2.5 text-xs text-slate-700 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    Seccional Asociada:{' '}
                    <strong className="text-slate-900">
                      Secc. {matchedSeccionalInfo.nroSeccional} — {matchedSeccionalInfo.nombre}
                    </strong>
                  </span>
                  <span className="font-mono text-slate-500">
                    {matchedSeccionalInfo.distrito} ({matchedSeccionalInfo.departamento})
                  </span>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-10 text-center text-xs text-slate-500">
            {effectiveTotal === 0
              ? 'La tabla padron2026 en Turso no contiene registros disponibles.'
              : 'Busque un ciudadano por su índice numero_ced en padron2026 para desplegar sus datos en el formulario.'}
          </div>
        )}
      </div>
    </div>
  );
};
