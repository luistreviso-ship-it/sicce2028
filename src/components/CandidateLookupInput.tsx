import React, { useEffect, useMemo, useState } from 'react';
import { Search, UserCheck, AlertCircle, AlertTriangle, Plus } from 'lucide-react';
import {
  lookupPadronByCedula,
  searchPadronInTurso,
} from '../services/firestoreService';
import { PadronRecord } from '../types/electoral';
import {
  SublistEligibilityRules,
  validateCandidateEligibility,
} from '../utils/validation';

interface CandidateLookupInputProps {
  padronCatalog: PadronRecord[];
  padronMap: Map<string, PadronRecord>;
  nextDefaultOrder: number;
  maxOrder: number;
  isUnipersonal?: boolean;
  cargoLabel?: string;
  eligibilityRules?: SublistEligibilityRules;
  onAddCandidate: (record: PadronRecord, orden: number) => string | null;
  disabled?: boolean;
}

export const CandidateLookupInput: React.FC<CandidateLookupInputProps> = ({
  padronCatalog,
  padronMap,
  nextDefaultOrder,
  maxOrder,
  isUnipersonal = false,
  cargoLabel,
  eligibilityRules,
  onAddCandidate,
  disabled = false,
}) => {
  const [queryText, setQueryText] = useState('');
  const [selectedRecord, setSelectedRecord] = useState<PadronRecord | null>(null);
  const [orderInput, setOrderInput] = useState<string>(String(nextDefaultOrder));
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [searchingDb, setSearchingDb] = useState(false);
  const [showDropdown, setShowDropdown] = useState(false);

  const [remoteSuggestions, setRemoteSuggestions] = useState<PadronRecord[]>([]);

  useEffect(() => {
    setOrderInput(String(isUnipersonal ? 1 : nextDefaultOrder));
  }, [nextDefaultOrder, isUnipersonal]);

  useEffect(() => {
    const clean = queryText.replace(/\D/g, '').trim();
    if (!showDropdown || clean.length < 4) {
      setRemoteSuggestions([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void searchPadronInTurso({ q: clean, pageSize: 8 })
        .then((res) => {
          if (!cancelled) setRemoteSuggestions(res.records);
        })
        .catch(() => {
          if (!cancelled) setRemoteSuggestions([]);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [queryText, showDropdown]);

  const suggestions = useMemo(() => {
    const q = queryText.replace(/\D/g, '').trim();
    if (!q) return [];
    const merged = new Map<string, PadronRecord>();
    for (const r of remoteSuggestions) {
      if (r.numero_ced) merged.set(r.numero_ced, r);
    }
    for (const r of padronCatalog) {
      if (merged.size >= 8) break;
      if ((r.numero_ced || '').includes(q)) {
        if (!merged.has(r.numero_ced)) merged.set(r.numero_ced, r);
      }
    }
    return Array.from(merged.values()).slice(0, 8);
  }, [queryText, padronCatalog, remoteSuggestions]);

  const handleSelectRecord = (rec: PadronRecord) => {
    setSelectedRecord(rec);
    setQueryText(rec.numero_ced);
    setShowDropdown(false);
    setLookupError(null);
  };

  const handleDirectCedulaSearch = async () => {
    const clean = queryText.replace(/\D/g, '').trim();
    if (!clean) {
      setLookupError('Ingrese un número numérico de Cédula de Identidad (numero_ced).');
      return;
    }
    setLookupError(null);
    setSearchingDb(true);
    try {
      const dbRecord = await lookupPadronByCedula(clean);
      if (dbRecord) {
        handleSelectRecord(dbRecord);
        return;
      }
      const fallbackLocal = padronMap.get(clean);
      if (fallbackLocal) {
        handleSelectRecord(fallbackLocal);
        return;
      }
      setSelectedRecord(null);
      setLookupError(
        `No se encontró numero_ced "${clean}" en la base de datos padron2026 en Turso. Todo candidato debe estar empadronado.`
      );
    } catch (err) {
      setSelectedRecord(null);
      setLookupError(
        err instanceof Error ? err.message : 'Error consultando padron2026 en Turso.'
      );
    } finally {
      setSearchingDb(false);
    }
  };

  const handleConfirmAdd = () => {
    if (!selectedRecord) {
      setLookupError('Primero busque y seleccione un candidato válido del PadronANR.');
      return;
    }
    const parsedOrder = isUnipersonal ? 1 : Number(orderInput);
    if (!Number.isInteger(parsedOrder) || parsedOrder < 1 || parsedOrder > maxOrder) {
      setLookupError(`El número de orden debe ser un entero entre 1 y ${maxOrder}.`);
      return;
    }

    const validationErr = onAddCandidate(selectedRecord, parsedOrder);
    if (validationErr) {
      setLookupError(validationErr);
      return;
    }

    setSelectedRecord(null);
    setQueryText('');
    setLookupError(null);
  };

  return (
    <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-4">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
        <div className={isUnipersonal ? 'lg:col-span-9 relative' : 'lg:col-span-7 relative'}>
          <label className="block text-xs font-semibold text-slate-700 mb-1.5">
            Buscar en padron2026 por índice numérico <span className="font-mono text-[#B91C1C]">numero_ced</span>
            {cargoLabel ? ` · ${cargoLabel}` : ''}
          </label>
          <div className="flex gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                value={queryText}
                disabled={disabled}
                onChange={(e) => {
                  const numericOnly = e.target.value.replace(/\D/g, '');
                  setQueryText(numericOnly);
                  setShowDropdown(true);
                  setLookupError(null);
                  if (selectedRecord && numericOnly !== selectedRecord.numero_ced) {
                    setSelectedRecord(null);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleDirectCedulaSearch();
                  }
                }}
                placeholder="Ej: 3825722 (solo número de cédula)..."
                className="w-full pl-9 pr-3 py-2 bg-white border border-slate-300 rounded-lg text-sm font-mono tabular-nums text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#B91C1C]/20 focus:border-[#B91C1C]"
              />
            </div>
            <button
              type="button"
              disabled={disabled || searchingDb}
              onClick={() => void handleDirectCedulaSearch()}
              className="px-3.5 py-2 bg-white border border-slate-300 text-slate-700 text-xs font-semibold rounded-lg hover:bg-slate-100 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              {searchingDb ? 'Buscando...' : 'Verificar C.I.'}
            </button>
          </div>

          {showDropdown && suggestions.length > 0 && (
            <div className="absolute z-30 left-0 right-0 mt-1 bg-white border border-slate-200 rounded-lg shadow-lg max-h-60 overflow-y-auto divide-y divide-slate-100">
              {suggestions.map((rec) => (
                <button
                  key={rec.numero_ced}
                  type="button"
                  onClick={() => handleSelectRecord(rec)}
                  className="w-full text-left px-3.5 py-2.5 hover:bg-slate-50 flex items-center justify-between gap-3 cursor-pointer"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900 truncate">
                      {rec.apellido}, {rec.nombre}
                    </p>
                    <p className="text-xs text-slate-500 truncate">
                      ({rec.cod_dpto}) {rec.desc_dep} · ({rec.cod_dist}) {rec.desc_dis} · Sec. {rec.codigo_sec}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <span className="font-mono text-xs font-semibold text-slate-800 block tabular-nums">
                      C.I. {rec.numero_ced}
                    </span>
                    <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                      Afil. {rec.fecha_afil}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        {!isUnipersonal && (
          <div className="lg:col-span-2">
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">
              N° Orden (1–{maxOrder})
            </label>
            <input
              type="number"
              min={1}
              max={maxOrder}
              disabled={disabled}
              value={orderInput}
              onChange={(e) => setOrderInput(e.target.value)}
              className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-sm font-mono tabular-nums text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#B91C1C]/20 focus:border-[#B91C1C]"
            />
          </div>
        )}

        <div className="lg:col-span-3">
          <button
            type="button"
            disabled={disabled || !selectedRecord}
            onClick={handleConfirmAdd}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 bg-[#B91C1C] text-white text-sm font-semibold rounded-lg hover:bg-[#991B1B] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer whitespace-nowrap"
          >
            <Plus className="w-4 h-4 shrink-0" />
            {isUnipersonal ? 'Asignar Candidato' : 'Agregar a Lista'}
          </button>
        </div>
      </div>

      {selectedRecord && (() => {
        const elig = eligibilityRules
          ? validateCandidateEligibility(selectedRecord, eligibilityRules)
          : validateCandidateEligibility(selectedRecord, {});
        return (
          <div className="space-y-2">
            <div className="bg-white border border-slate-200 rounded-lg p-3.5 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
              <div>
                <span className="text-slate-500 block">Apellido y Nombre</span>
                <span className="font-semibold text-slate-900 flex items-center gap-1 mt-0.5">
                  <UserCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  {selectedRecord.apellido}, {selectedRecord.nombre}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block">numero_ced / Edad (fecha_naci)</span>
                <span className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5 block">
                  {selectedRecord.numero_ced} ·{' '}
                  {elig.ageYears !== null ? `${elig.ageYears} años` : 'Edad s/d'} (
                  {selectedRecord.fecha_naci || 's/d'})
                </span>
              </div>
              <div>
                <span className="text-slate-500 block">sexo</span>
                <span className="font-mono font-semibold text-slate-800 mt-0.5 block">
                  {selectedRecord.sexo || 's/d'}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block">n_partido</span>
                <span
                  className={`font-semibold mt-0.5 block truncate ${
                    elig.partyValid ? 'text-emerald-700' : 'text-red-700'
                  }`}
                >
                  {selectedRecord.n_partido || 's/d'}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block">Dpto. / Distrito</span>
                <span className="font-medium text-slate-800 mt-0.5 block truncate">
                  {selectedRecord.cod_dpto} {selectedRecord.desc_dep} · {selectedRecord.cod_dist} {selectedRecord.desc_dis}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block">codigo_sec / Antigüedad Afil.</span>
                <span className="font-mono font-semibold text-slate-800 tabular-nums mt-0.5 block">
                  Sec. {selectedRecord.codigo_sec} · {elig.affiliationYears !== null ? `${elig.affiliationYears} año(s)` : selectedRecord.fecha_afil || 's/d'}
                </span>
              </div>
            </div>
            {(elig.deptErrors.length > 0 ||
              elig.affiliationErrors.length > 0 ||
              elig.ageErrors.length > 0 ||
              elig.seccionalErrors.length > 0 ||
              elig.partyErrors.length > 0) && (
              <div className="flex items-start gap-2 text-xs text-amber-900 bg-amber-50 border border-amber-300 rounded-lg p-2.5">
                <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <span>
                  <strong className="text-amber-950">Pasa a Observación automática:</strong>{' '}
                  {[
                    ...elig.partyErrors,
                    ...elig.deptErrors,
                    ...elig.affiliationErrors,
                    ...elig.ageErrors,
                    ...elig.seccionalErrors,
                  ].join(' ')}{' '}
                  Puede agregar al candidato y la candidatura se podrá grabar en estado OBSERVADA (o INCOMPLETA si faltan escaños).
                </span>
              </div>
            )}
          </div>
        );
      })()}

      {lookupError && (
        <div className="flex items-start gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-2.5">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{lookupError}</span>
        </div>
      )}
    </div>
  );
};
