import React, { useState } from 'react';
import {
  Trash2,
  CheckCircle2,
  AlertTriangle,
  Users,
  ListChecks,
  Zap,
  AlertCircle,
} from 'lucide-react';
import {
  fetchEligiblePadronFromTurso,
  lookupPadronBatch,
  lookupPadronByCedula,
} from '../services/firestoreService';
import {
  CandidateEntry,
  CandidatureModuleType,
  CandidatureSublist,
  PadronRecord,
} from '../types/electoral';
import {
  calculateCompletedYears,
  evaluateFiveSeatQuotaBlocks,
  getSublistEligibilityRules,
  isFemaleSexo,
  parseElectoralDate,
  QUOTA_YOUTH_MAX_AGE,
  sublistRequiresFiveSeatQuota,
  validateCandidateEligibility,
} from '../utils/validation';
import { CandidateLookupInput } from './CandidateLookupInput';

interface PlurinominalListBuilderProps {
  sublist: CandidatureSublist;
  padronCatalog: PadronRecord[];
  padronMap: Map<string, PadronRecord>;
  moduleType?: CandidatureModuleType;
  departamento?: string;
  seccional?: string;
  onChange: (updated: CandidatureSublist) => void;
  excludedCedulas?: Set<string>;
  readOnly?: boolean;
}

function buildEntryFromPadron(
  record: PadronRecord,
  orden: number,
  cargo: string
): CandidateEntry {
  return {
    orden,
    numero_ced: record.numero_ced,
    apellido: record.apellido,
    nombre: record.nombre,
    telefono: '',
    cod_dpto: record.cod_dpto,
    desc_dep: record.desc_dep,
    cod_dist: record.cod_dist,
    desc_dis: record.desc_dis,
    codigo_sec: record.codigo_sec,
    fecha_naci: record.fecha_naci,
    fecha_afil: record.fecha_afil,
    n_partido: record.n_partido,
    sexo: record.sexo,
    cargoLabel: cargo,
  };
}

export const PlurinominalListBuilder: React.FC<PlurinominalListBuilderProps> = ({
  sublist,
  padronCatalog,
  padronMap,
  moduleType,
  departamento,
  seccional,
  onChange,
  excludedCedulas,
  readOnly = false,
}) => {
  const eligibilityRules = getSublistEligibilityRules(
    moduleType,
    sublist,
    departamento,
    seccional
  );
  const isUnipersonal = sublist.tipo === 'UNIPERSONAL';
  const loadedCount = sublist.candidates.length;
  const availableSeats = Math.max(0, sublist.requiredSeats - loadedCount);
  const isComplete = loadedCount === sublist.requiredSeats;

  // Inline per-seat numero_ced inputs for empty ("Sin Registro") slots
  const [slotCedulas, setSlotCedulas] = useState<Record<number, string>>({});
  const [slotErrors, setSlotErrors] = useState<Record<number, string>>({});
  const [slotLoading, setSlotLoading] = useState<Record<number, boolean>>({});

  // Automatic multi-seat form by numero_ced (Escaños 1..N)
  const [showBatchCedulaForm, setShowBatchCedulaForm] = useState(false);
  const [batchSlotCedulas, setBatchSlotCedulas] = useState<Record<number, string>>({});
  const [batchTextArea, setBatchTextArea] = useState('');
  const [batchFeedback, setBatchFeedback] = useState<string | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [fillError, setFillError] = useState<string | null>(null);
  const [fillingFromPadron, setFillingFromPadron] = useState(false);
  const [batchProcessing, setBatchProcessing] = useState(false);

  const usedOrders = new Set(sublist.candidates.map((c) => c.orden));
  let nextDefaultOrder = 1;
  while (usedOrders.has(nextDefaultOrder) && nextDefaultOrder < sublist.requiredSeats) {
    nextDefaultOrder++;
  }

  const resolvePadronRecord = async (cedulaRaw: string): Promise<PadronRecord | null> => {
    const clean = cedulaRaw.trim();
    if (!clean) return null;
    const localHit = padronMap.get(clean);
    if (localHit) return localHit;
    return lookupPadronByCedula(clean);
  };

  const handleAddCandidate = (record: PadronRecord, orden: number): string | null => {
    if (sublist.candidates.some((c) => c.numero_ced === record.numero_ced)) {
      return `El ciudadano C.I. ${record.numero_ced} ya se encuentra cargado en esta lista.`;
    }
    if (!isUnipersonal && sublist.candidates.length >= sublist.requiredSeats) {
      return `Ya se completaron los ${sublist.requiredSeats} escaños asignados para esta lista.`;
    }
    if (!isUnipersonal && sublist.candidates.some((c) => c.orden === orden)) {
      return `El número de orden #${orden} ya está ocupado en esta lista. Elija otro orden único.`;
    }

    const newEntry = buildEntryFromPadron(record, isUnipersonal ? 1 : orden, sublist.cargo);
    const nextCandidates = isUnipersonal
      ? [newEntry]
      : [...sublist.candidates, newEntry].sort((a, b) => a.orden - b.orden);

    onChange({ ...sublist, candidates: nextCandidates });
    return null;
  };

  const handleAssignSlotByCedula = async (orden: number, overrideCedula?: string) => {
    const raw = (overrideCedula ?? slotCedulas[orden] ?? '').trim();
    if (!raw) {
      setSlotErrors((prev) => ({ ...prev, [orden]: 'Ingrese un numero_ced.' }));
      return;
    }

    setSlotErrors((prev) => {
      const next = { ...prev };
      delete next[orden];
      return next;
    });
    setSlotLoading((prev) => ({ ...prev, [orden]: true }));

    try {
      const rec = await resolvePadronRecord(raw);
      if (!rec) {
        setSlotErrors((prev) => ({
          ...prev,
          [orden]: `numero_ced ${raw} no figura en PadronANR.`,
        }));
        return;
      }
      const err = handleAddCandidate(rec, orden);
      if (err) {
        setSlotErrors((prev) => ({ ...prev, [orden]: err }));
        return;
      }
      setSlotCedulas((prev) => {
        const next = { ...prev };
        delete next[orden];
        return next;
      });
    } finally {
      setSlotLoading((prev) => ({ ...prev, [orden]: false }));
    }
  };

  const handleBatchAutoLoad = async () => {
    setBatchError(null);
    setBatchFeedback(null);
    setBatchProcessing(true);

    try {
      const assignments: { orden: number; cedula: string }[] = [];
      const pastedList = batchTextArea
        .split(/[\r\n,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      if (pastedList.length > 0) {
        let pIdx = 0;
        for (let pos = 1; pos <= sublist.requiredSeats && pIdx < pastedList.length; pos++) {
          if (sublist.candidates.some((c) => c.orden === pos)) continue;
          assignments.push({ orden: pos, cedula: pastedList[pIdx++] });
        }
      } else {
        for (let pos = 1; pos <= sublist.requiredSeats; pos++) {
          const val = (batchSlotCedulas[pos] || '').trim();
          if (val) assignments.push({ orden: pos, cedula: val });
        }
      }

      if (assignments.length === 0) {
        setBatchError('Ingrese al menos una cédula (numero_ced) para cargar automáticamente.');
        return;
      }

      const cedulasToFetch = assignments
        .map((a) => a.cedula)
        .filter((c) => !padronMap.has(c));
      const fetchedBatch =
        cedulasToFetch.length > 0 ? await lookupPadronBatch(cedulasToFetch) : [];
      const localLookup = new Map<string, PadronRecord>(padronMap);
      for (const r of fetchedBatch) {
        if (r.numero_ced) localLookup.set(r.numero_ced, r);
      }

      const existingCedulas = new Set(sublist.candidates.map((c) => c.numero_ced));
      const existingOrders = new Set(sublist.candidates.map((c) => c.orden));
      const newEntries: CandidateEntry[] = [];
      const errors: string[] = [];
      let autoObsCount = 0;

      for (const item of assignments) {
        if (existingOrders.has(item.orden)) {
          errors.push(`Escaño #${item.orden} ya ocupado.`);
          continue;
        }
        const rec = localLookup.get(item.cedula) || (await resolvePadronRecord(item.cedula));
        if (!rec) {
          errors.push(`Escaño #${item.orden}: numero_ced ${item.cedula} no existe en PadronANR.`);
          continue;
        }
        const elig = validateCandidateEligibility(rec, eligibilityRules);
        const hasCrossSublistDup = Boolean(excludedCedulas && excludedCedulas.has(rec.numero_ced));
        if (!elig.valid || hasCrossSublistDup) {
          autoObsCount++;
        }
        if (existingCedulas.has(rec.numero_ced)) {
          errors.push(`Escaño #${item.orden}: C.I. ${item.cedula} está duplicada en esta lista.`);
          continue;
        }
        existingCedulas.add(rec.numero_ced);
        existingOrders.add(item.orden);
        newEntries.push(buildEntryFromPadron(rec, item.orden, sublist.cargo));
      }

      if (newEntries.length > 0) {
        onChange({
          ...sublist,
          candidates: [...sublist.candidates, ...newEntries].sort((a, b) => a.orden - b.orden),
        });
        setBatchFeedback(
          autoObsCount > 0
            ? `Se cargaron ${newEntries.length} candidato(s) desde PadronANR (${autoObsCount} con observación automática).`
            : `Se cargaron automáticamente ${newEntries.length} candidato(s) validados desde PadronANR.`
        );
        setBatchTextArea('');
        setBatchSlotCedulas({});
      }

      if (errors.length > 0) {
        setBatchError(errors.slice(0, 6).join(' | '));
      }
    } finally {
      setBatchProcessing(false);
    }
  };

  const handleUpdateOrder = (cedula: string, newOrderRaw: string) => {
    const parsed = Number(newOrderRaw);
    if (!Number.isInteger(parsed)) return;
    const updated = sublist.candidates.map((c) =>
      c.numero_ced === cedula ? { ...c, orden: parsed } : c
    );
    onChange({ ...sublist, candidates: updated });
  };

  const handleUpdateCandidateField = (
    cedula: string,
    field: 'apellido' | 'nombre' | 'telefono' | 'observacion',
    value: string
  ) => {
    const updated = sublist.candidates.map((c) =>
      c.numero_ced === cedula ? { ...c, [field]: value } : c
    );
    onChange({ ...sublist, candidates: updated });
  };

  const handleRemoveCandidate = (cedula: string) => {
    onChange({
      ...sublist,
      candidates: sublist.candidates.filter((c) => c.numero_ced !== cedula),
    });
  };

  const handleFillRemainingFromPadron = async () => {
    setFillError(null);
    setFillingFromPadron(true);
    try {
      const currentSet = new Set(sublist.candidates.map((c) => c.numero_ced));
      const currentOrders = new Set(sublist.candidates.map((c) => c.orden));

      const missingOrders: number[] = [];
      for (let i = 1; i <= sublist.requiredSeats; i++) {
        if (!currentOrders.has(i)) missingOrders.push(i);
      }

      const remoteRows = await fetchEligiblePadronFromTurso({
        departamento:
          eligibilityRules.requiredDepartamento || eligibilityRules.seccionalDepartamento,
        seccional:
          eligibilityRules.requiredSeccionalCode !== null &&
          eligibilityRules.requiredSeccionalCode !== undefined
            ? String(eligibilityRules.requiredSeccionalCode)
            : undefined,
        limit: 250,
      });

      const mergedPoolMap = new Map<string, PadronRecord>();
      for (const r of remoteRows) {
        if (r.numero_ced) mergedPoolMap.set(r.numero_ced, r);
      }
      for (const r of padronCatalog) {
        if (r.numero_ced && !mergedPoolMap.has(r.numero_ced)) {
          mergedPoolMap.set(r.numero_ced, r);
        }
      }

      const eligible = Array.from(mergedPoolMap.values()).filter(
        (r) =>
          Boolean(r.numero_ced) &&
          !currentSet.has(r.numero_ced) &&
          !(excludedCedulas && excludedCedulas.has(r.numero_ced)) &&
          validateCandidateEligibility(r, eligibilityRules).valid
      );

      if (eligible.length === 0) {
        setFillError(
          `No se encontraron afiliados disponibles en el PadronANR de Turso que cumplan los requisitos (${eligibilityRules.ruleSummary || 'generales'}).`
        );
        return;
      }

      const availablePool = eligible.slice();
      const added: CandidateEntry[] = [];
      const requiresQuota = sublistRequiresFiveSeatQuota(
        sublist.requiredSeats,
        moduleType,
        sublist.key
      );

      if (!requiresQuota) {
        for (let idx = 0; idx < missingOrders.length && idx < availablePool.length; idx++) {
          const rec = availablePool[idx];
          added.push(buildEntryFromPadron(rec, missingOrders[idx], sublist.cargo));
        }
      } else {
        const candidateAge = (r: PadronRecord): number | null => {
          const bd = parseElectoralDate(r.fecha_naci);
          return bd ? calculateCompletedYears(bd) : null;
        };
        const takeMatching = (pred: (r: PadronRecord) => boolean): PadronRecord | null => {
          const idx = availablePool.findIndex(pred);
          if (idx === -1) return null;
          return availablePool.splice(idx, 1)[0];
        };

        const existingByOrder = new Map<number, CandidateEntry>();
        sublist.candidates.forEach((c) => existingByOrder.set(c.orden, c));

        for (let start = 1; start <= sublist.requiredSeats; start += 5) {
          const end = Math.min(start + 4, sublist.requiredSeats);
          const isCompleteFiveBlock = end - start + 1 === 5;
          let hasFemale = false;
          let hasYouth = false;
          const emptyInBlock: number[] = [];

          for (let pos = start; pos <= end; pos++) {
            const ex = existingByOrder.get(pos);
            if (ex) {
              const src = padronMap.get(ex.numero_ced) || ex;
              if (isFemaleSexo(src.sexo)) hasFemale = true;
              const age = candidateAge(src as PadronRecord);
              if (age !== null && age <= QUOTA_YOUTH_MAX_AGE) hasYouth = true;
            } else {
              emptyInBlock.push(pos);
            }
          }

          for (const pos of emptyInBlock) {
            if (availablePool.length === 0) break;
            let chosen: PadronRecord | null = null;
            if (isCompleteFiveBlock && !hasFemale && !hasYouth) {
              chosen =
                takeMatching((r) => {
                  const age = candidateAge(r);
                  return isFemaleSexo(r.sexo) && age !== null && age <= QUOTA_YOUTH_MAX_AGE;
                }) ||
                takeMatching((r) => isFemaleSexo(r.sexo)) ||
                takeMatching((r) => {
                  const age = candidateAge(r);
                  return age !== null && age <= QUOTA_YOUTH_MAX_AGE;
                });
            } else if (isCompleteFiveBlock && !hasFemale) {
              chosen = takeMatching((r) => isFemaleSexo(r.sexo));
            } else if (isCompleteFiveBlock && !hasYouth) {
              chosen = takeMatching((r) => {
                const age = candidateAge(r);
                return age !== null && age <= QUOTA_YOUTH_MAX_AGE;
              });
            }
            if (!chosen) {
              chosen = availablePool.shift() || null;
            }
            if (!chosen) break;
            if (isFemaleSexo(chosen.sexo)) hasFemale = true;
            const chosenAge = candidateAge(chosen);
            if (chosenAge !== null && chosenAge <= QUOTA_YOUTH_MAX_AGE) hasYouth = true;
            added.push(buildEntryFromPadron(chosen, pos, sublist.cargo));
          }
        }
      }

      onChange({
        ...sublist,
        candidates: [...sublist.candidates, ...added].sort((a, b) => a.orden - b.orden),
      });
    } catch (err) {
      setFillError(
        err instanceof Error
          ? err.message
          : 'Error al consultar afiliados disponibles en Turso.'
      );
    } finally {
      setFillingFromPadron(false);
    }
  };

  const orderCounts = new Map<number, number>();
  sublist.candidates.forEach((c) => {
    orderCounts.set(c.orden, (orderCounts.get(c.orden) || 0) + 1);
  });
  const hasOrderDuplicates = Array.from(orderCounts.values()).some((cnt) => cnt > 1);

  const candidateByOrder = new Map<number, CandidateEntry>();
  const extraOrDuplicateCandidates: CandidateEntry[] = [];
  for (const cand of sublist.candidates) {
    if (
      cand.orden >= 1 &&
      cand.orden <= sublist.requiredSeats &&
      !candidateByOrder.has(cand.orden)
    ) {
      candidateByOrder.set(cand.orden, cand);
    } else {
      extraOrDuplicateCandidates.push(cand);
    }
  }

  const seatSlots = Array.from({ length: sublist.requiredSeats }, (_, i) => i + 1);
  const autoObservedCount = sublist.candidates.filter((c) => {
    const src = padronMap.get(c.numero_ced) || c;
    const el = validateCandidateEligibility(src, eligibilityRules);
    return !el.valid || Boolean(excludedCedulas && excludedCedulas.has(c.numero_ced));
  }).length;
  const quotaBlocks = evaluateFiveSeatQuotaBlocks(sublist, padronMap, moduleType);
  const quotaViolationCount = quotaBlocks.filter(
    (b) => b.isBlockFull && !b.compliant
  ).length;

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-slate-200">
        <div>
          <h3 className="text-base font-bold text-slate-900">{sublist.label}</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            {sublist.tipo === 'UNIPERSONAL' ? 'Candidatura Unipersonal' : 'Candidatura Plurinominal'}
            {' · '}
            {sublist.cargo}
            {sublist.departamento ? ` · ${sublist.departamento}` : ''}
          </p>
          {eligibilityRules.ruleSummary && (
            <p className="text-[11px] font-semibold text-[#B91C1C] mt-1">
              {eligibilityRules.ruleSummary}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-6 text-xs">
          <div>
            <span className="text-slate-500 block">Escaños Obligatorios</span>
            <span className="font-mono font-bold text-slate-900 text-sm tabular-nums">
              {sublist.requiredSeats}
            </span>
          </div>
          <div>
            <span className="text-slate-500 block">Cargados</span>
            <span className="font-mono font-bold text-slate-900 text-sm tabular-nums">
              {loadedCount}
            </span>
          </div>
          <div>
            <span className="text-slate-500 block">Disponibles</span>
            <span
              className={`font-mono font-bold text-sm tabular-nums ${
                availableSeats === 0 ? 'text-emerald-700' : 'text-amber-700'
              }`}
            >
              {availableSeats}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 font-semibold">
            {isComplete && !hasOrderDuplicates ? (
              <span className="text-emerald-700 inline-flex items-center gap-1">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                Lista Completa
              </span>
            ) : (
              <span className="text-red-700 inline-flex items-center gap-1">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                {hasOrderDuplicates ? 'Orden Duplicado (Observada)' : `Incompleta · Faltan ${availableSeats}`}
              </span>
            )}
            {autoObservedCount > 0 && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 border border-amber-300 text-amber-800 text-[11px] font-bold">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                {autoObservedCount} en Observación
              </span>
            )}
            {quotaViolationCount > 0 && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 border border-amber-300 text-amber-800 text-[11px] font-bold">
                <AlertCircle className="w-3 h-3 shrink-0" />
                {quotaViolationCount} tramo(s) sin cuota (Observada)
              </span>
            )}
          </div>
        </div>
      </div>

      {quotaBlocks.length > 0 && (
        <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="font-bold text-slate-800">
              Control cada 5 lugares (mín. 1 mujer sexo F y 1 persona &le; {QUOTA_YOUTH_MAX_AGE} años)
            </span>
            <span className="text-slate-500 font-mono tabular-nums">
              {quotaBlocks.filter((b) => b.compliant).length}/{quotaBlocks.length} tramos cumplidos
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            {quotaBlocks.map((block) => {
              const failed = block.isBlockFull && !block.compliant;
              const passed = block.compliant;
              return (
                <div
                  key={`${block.startOrder}-${block.endOrder}`}
                  className={`px-2.5 py-1.5 rounded-md border text-[11px] font-mono tabular-nums flex items-center gap-2 ${
                    failed
                      ? 'bg-amber-50 border-amber-300 text-amber-900 font-semibold'
                      : passed
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-800 font-semibold'
                        : 'bg-white border-slate-200 text-slate-600'
                  }`}
                >
                  <span>
                    #{block.startOrder}-#{block.endOrder} ({block.filledCount}/5)
                  </span>
                  <span className={block.hasFemale ? 'text-emerald-700' : failed ? 'text-amber-800' : 'text-slate-600'}>
                    F:{block.femaleCount}
                  </span>
                  <span className={block.hasYouth ? 'text-emerald-700' : failed ? 'text-amber-800' : 'text-slate-600'}>
                    &le;{QUOTA_YOUTH_MAX_AGE}:{block.youthCount}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!readOnly && (
        <CandidateLookupInput
          padronCatalog={padronCatalog}
          padronMap={padronMap}
          nextDefaultOrder={nextDefaultOrder}
          maxOrder={sublist.requiredSeats}
          isUnipersonal={isUnipersonal}
          cargoLabel={sublist.cargo}
          eligibilityRules={eligibilityRules}
          onAddCandidate={handleAddCandidate}
        />
      )}

      {!readOnly && availableSeats > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
          <button
            type="button"
            onClick={() => setShowBatchCedulaForm((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 bg-white text-slate-800 font-semibold rounded-lg hover:bg-slate-50 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <ListChecks className="w-3.5 h-3.5 text-[#B91C1C]" />
            {showBatchCedulaForm
              ? 'Ocultar Formulario Automático por Cédulas'
              : `Formulario Automático por numero_ced (${sublist.requiredSeats} escaños)`}
          </button>

          <button
            type="button"
            disabled={fillingFromPadron}
            onClick={() => void handleFillRemainingFromPadron()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-100 text-slate-700 font-semibold rounded-lg hover:bg-slate-200 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <Users className="w-3.5 h-3.5 shrink-0" />
            {fillingFromPadron
              ? 'Consultando Turso...'
              : `Asignar desde Padrón (${availableSeats} vacantes)`}
          </button>
        </div>
      )}

      {!readOnly && fillError && (
        <div className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg p-2.5 flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{fillError}</span>
        </div>
      )}

      {!readOnly && showBatchCedulaForm && availableSeats > 0 && (
        <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                <Zap className="w-3.5 h-3.5 text-[#B91C1C]" />
                Carga Automática de {sublist.requiredSeats} Escaño(s) mediante numero_ced
              </h4>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Complete los campos por escaño o pegue un listado de numero_ced (una por línea o separadas por coma) para autocompletar desde PadronANR.
              </p>
            </div>
            <button
              type="button"
              disabled={batchProcessing}
              onClick={() => void handleBatchAutoLoad()}
              className="px-3.5 py-2 bg-[#B91C1C] text-white text-xs font-semibold rounded-lg hover:bg-[#991B1B] disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
            >
              {batchProcessing ? 'Validando PadronANR...' : 'Cargar y Validar en PadronANR'}
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <div className="lg:col-span-8">
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2 max-h-64 overflow-y-auto pr-1">
                {seatSlots.map((pos) => {
                  const occupied = candidateByOrder.get(pos);
                  return (
                    <div key={pos} className="space-y-1">
                      <label className="block text-[11px] font-mono font-semibold text-slate-600 tabular-nums">
                        Escaño #{pos}
                      </label>
                      {occupied ? (
                        <div className="px-2.5 py-1.5 bg-emerald-50 border border-emerald-200 rounded text-[11px] font-mono text-emerald-800 truncate">
                          {occupied.numero_ced} · Cargado
                        </div>
                      ) : (
                        <input
                          type="text"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          value={batchSlotCedulas[pos] || ''}
                          onChange={(e) => {
                            const numericOnly = e.target.value.replace(/\D/g, '');
                            setBatchSlotCedulas((prev) => ({ ...prev, [pos]: numericOnly }));
                          }}
                          placeholder="numero_ced"
                          className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded text-xs font-mono text-slate-900"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="lg:col-span-4 space-y-1.5">
              <label className="block text-[11px] font-semibold text-slate-700">
                O pegar lista de numero_ced (lote):
              </label>
              <textarea
                rows={5}
                value={batchTextArea}
                onChange={(e) => setBatchTextArea(e.target.value)}
                placeholder={'1420000\n1439371\n1458742'}
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-xs font-mono"
              />
            </div>
          </div>

          {batchFeedback && (
            <div className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg p-2.5 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{batchFeedback}</span>
            </div>
          )}
          {batchError && (
            <div className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg p-2.5 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{batchError}</span>
            </div>
          )}
        </div>
      )}

      {/* Full Seat Table (1..requiredSeats) ordered ascending, showing "Sin Registro" for empty seats */}
      <div className="overflow-x-auto border border-slate-200 rounded-lg">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-semibold text-slate-600">
              <th className="py-2.5 px-3 w-28">Número de Orden</th>
              <th className="py-2.5 px-3">Nombres y Apellidos</th>
              <th className="py-2.5 px-3">Cédula de Identidad</th>
              <th className="py-2.5 px-3">Teléfono</th>
              <th className="py-2.5 px-3">Observación</th>
              {!readOnly && <th className="py-2.5 px-3 text-right w-14">Acción</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-xs">
            {seatSlots.map((pos) => {
              const cand = candidateByOrder.get(pos);
              if (!cand) {
                return (
                  <tr key={`empty-${pos}`} className="bg-slate-50/40">
                    <td className="py-2 px-3 font-mono font-bold text-slate-500 tabular-nums">
                      #{pos}
                    </td>
                    <td className="py-2 px-3">
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="italic font-medium text-slate-500">
                          Sin Registro
                        </span>
                        {!readOnly && (
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              inputMode="numeric"
                              pattern="[0-9]*"
                              value={slotCedulas[pos] || ''}
                              onChange={(e) => {
                                const val = e.target.value.replace(/\D/g, '');
                                setSlotCedulas((prev) => ({ ...prev, [pos]: val }));
                                if (val && padronMap.has(val)) {
                                  void handleAssignSlotByCedula(pos, val);
                                }
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleAssignSlotByCedula(pos);
                                }
                              }}
                              placeholder="C.I. numérica..."
                              className="w-36 px-2.5 py-1 bg-white border border-slate-300 rounded text-xs font-mono text-slate-900 focus:outline-none focus:border-[#B91C1C]"
                            />
                            <button
                              type="button"
                              disabled={slotLoading[pos]}
                              onClick={() => void handleAssignSlotByCedula(pos)}
                              className="px-2.5 py-1 bg-slate-900 text-white text-[11px] font-semibold rounded hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                            >
                              {slotLoading[pos] ? '...' : 'Cargar'}
                            </button>
                            {slotErrors[pos] && (
                              <span className="text-[11px] text-red-700 font-medium">
                                {slotErrors[pos]}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </td>
                    <td className="py-2 px-3 italic text-slate-400">Sin Registro</td>
                    <td className="py-2 px-3 italic text-slate-400">Sin Registro</td>
                    <td className="py-2 px-3 italic text-slate-400">Sin Registro</td>
                    {!readOnly && <td className="py-2 px-3 text-right text-slate-400">—</td>}
                  </tr>
                );
              }

              const isDupOrder = (orderCounts.get(cand.orden) || 0) > 1;
              const invalidRange = cand.orden < 1 || cand.orden > sublist.requiredSeats;
              const padronRec = padronMap.get(cand.numero_ced);
              const padronSource = padronRec
                ? {
                    ...cand,
                    ...padronRec,
                    n_partido: padronRec.n_partido || cand.n_partido,
                    sexo: padronRec.sexo || cand.sexo,
                    fecha_naci: padronRec.fecha_naci || cand.fecha_naci,
                    fecha_afil: padronRec.fecha_afil || cand.fecha_afil,
                  }
                : cand;
              const rowElig = validateCandidateEligibility(padronSource, eligibilityRules);
              const isCrossSublist = Boolean(
                excludedCedulas && excludedCedulas.has(cand.numero_ced)
              );
              const hasRowAutoObs = !rowElig.valid || isCrossSublist;
              const hasManualObs = Boolean((cand.observacion || '').trim());
              const hasAnyObs = hasRowAutoObs || hasManualObs;
              return (
                <tr
                  key={cand.numero_ced}
                  className={
                    hasAnyObs ? 'bg-amber-50/50 hover:bg-amber-50/80' : 'hover:bg-slate-50/70'
                  }
                >
                  <td className="py-2 px-3">
                    {isUnipersonal || readOnly ? (
                      <span className="font-mono font-bold text-slate-900 tabular-nums">
                        #{cand.orden}
                      </span>
                    ) : (
                      <input
                        type="number"
                        min={1}
                        max={sublist.requiredSeats}
                        value={cand.orden}
                        onChange={(e) => handleUpdateOrder(cand.numero_ced, e.target.value)}
                        className={`w-16 px-2 py-1 rounded border font-mono tabular-nums text-xs ${
                          isDupOrder || invalidRange
                            ? 'border-red-500 bg-red-50 text-red-800 font-bold'
                            : 'border-slate-300 bg-white text-slate-900'
                        }`}
                      />
                    )}
                  </td>
                  <td className="py-2 px-3">
                    {readOnly ? (
                      <span className="font-medium text-slate-900">
                        {cand.nombre} {cand.apellido}
                      </span>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        <input
                          type="text"
                          value={cand.nombre}
                          onChange={(e) =>
                            handleUpdateCandidateField(cand.numero_ced, 'nombre', e.target.value)
                          }
                          placeholder="Nombres"
                          className="w-28 px-2 py-1 border border-slate-200 rounded text-xs font-medium text-slate-900 bg-white focus:border-[#B91C1C] focus:outline-none"
                        />
                        <input
                          type="text"
                          value={cand.apellido}
                          onChange={(e) =>
                            handleUpdateCandidateField(cand.numero_ced, 'apellido', e.target.value)
                          }
                          placeholder="Apellidos"
                          className="w-28 px-2 py-1 border border-slate-200 rounded text-xs font-medium text-slate-900 bg-white focus:border-[#B91C1C] focus:outline-none"
                        />
                      </div>
                    )}
                  </td>
                  <td className="py-2 px-3 font-mono font-semibold text-slate-800 tabular-nums whitespace-nowrap">
                    <div>{cand.numero_ced}</div>
                    <div className="text-[10px] font-normal text-slate-500">
                      Sexo: {(padronSource.sexo || 's/d').trim() || 's/d'} ·{' '}
                      {rowElig.ageYears !== null ? `${rowElig.ageYears} años` : 'Edad s/d'} ·{' '}
                      {padronSource.n_partido || 's/d'}
                    </div>
                  </td>
                  <td className="py-2 px-3">
                    {readOnly ? (
                      <span className="font-mono text-slate-700">
                        {cand.telefono || 'Sin Registro'}
                      </span>
                    ) : (
                      <input
                        type="tel"
                        value={cand.telefono || ''}
                        onChange={(e) =>
                          handleUpdateCandidateField(cand.numero_ced, 'telefono', e.target.value)
                        }
                        placeholder="0981 000 000"
                        className="w-32 px-2 py-1 border border-slate-300 rounded text-xs font-mono text-slate-900 bg-white focus:border-[#B91C1C] focus:outline-none"
                      />
                    )}
                  </td>
                  <td className="py-2 px-3 space-y-1">
                    {!rowElig.partyValid && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-300 text-amber-800 text-[10px] font-bold">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        Candidato no Afiliado a la ANR
                      </span>
                    )}
                    {!rowElig.deptValid && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-300 text-amber-800 text-[10px] font-bold">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        Dpto. distinto ({padronSource.desc_dep || 's/d'})
                      </span>
                    )}
                    {!rowElig.affiliationValid && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-300 text-amber-800 text-[10px] font-bold">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        Afiliación &lt; 1 año ({padronSource.fecha_afil || 's/d'})
                      </span>
                    )}
                    {!rowElig.ageValid && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-300 text-amber-800 text-[10px] font-bold">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        Edad {rowElig.ageYears !== null ? `${rowElig.ageYears} años` : 's/d'} (&lt;{' '}
                        {eligibilityRules.minAge} años)
                      </span>
                    )}
                    {!rowElig.seccionalValid && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-300 text-amber-800 text-[10px] font-bold">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        Figura en Seccional {padronSource.codigo_sec || 's/d'} (
                        {padronSource.desc_dep || 'Sin Dpto.'}
                        {padronSource.desc_dis ? ` · ${padronSource.desc_dis}` : ''})
                      </span>
                    )}
                    {isCrossSublist && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-300 text-amber-800 text-[10px] font-bold">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        Figura en otra sublista
                      </span>
                    )}
                    {readOnly ? (
                      <span
                        className={`block ${
                          hasManualObs || hasRowAutoObs
                            ? 'text-amber-800 font-semibold'
                            : 'text-slate-700'
                        }`}
                      >
                        {cand.observacion || (!hasRowAutoObs ? 'Sin observación' : '')}
                      </span>
                    ) : (
                      <input
                        type="text"
                        value={cand.observacion || ''}
                        onChange={(e) =>
                          handleUpdateCandidateField(cand.numero_ced, 'observacion', e.target.value)
                        }
                        placeholder={
                          !hasRowAutoObs ? 'Sin observación' : 'Nota adicional (opcional)...'
                        }
                        className={`w-44 px-2 py-1 border rounded text-xs bg-white focus:border-[#B91C1C] focus:outline-none ${
                          hasManualObs
                            ? 'border-amber-300 text-amber-800 font-medium'
                            : 'border-slate-200 text-slate-800'
                        }`}
                      />
                    )}
                  </td>
                  {!readOnly && (
                    <td className="py-2 px-3 text-right">
                      <button
                        type="button"
                        onClick={() => handleRemoveCandidate(cand.numero_ced)}
                        title="Quitar candidato"
                        className="p-1.5 text-slate-500 hover:text-red-700 hover:bg-red-50 rounded transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  )}
                </tr>
              );
            })}

            {extraOrDuplicateCandidates.map((cand, idx) => (
              <tr key={`dup-${cand.numero_ced}-${idx}`} className="bg-red-50/60">
                <td className="py-2 px-3">
                  <input
                    type="number"
                    min={1}
                    max={sublist.requiredSeats}
                    disabled={readOnly}
                    value={cand.orden}
                    onChange={(e) => handleUpdateOrder(cand.numero_ced, e.target.value)}
                    className="w-16 px-2 py-1 rounded border border-red-500 bg-red-50 text-red-800 font-mono font-bold tabular-nums text-xs"
                  />
                </td>
                <td className="py-2 px-3 font-medium text-red-900">
                  {cand.nombre} {cand.apellido}
                </td>
                <td className="py-2 px-3 font-mono font-semibold text-red-900 tabular-nums">
                  {cand.numero_ced}
                </td>
                <td className="py-2 px-3 font-mono text-red-800">
                  {cand.telefono || 'Sin Registro'}
                </td>
                <td className="py-2 px-3 text-red-800 font-semibold">
                  Orden duplicado o fuera de rango
                </td>
                {!readOnly && (
                  <td className="py-2 px-3 text-right">
                    <button
                      type="button"
                      onClick={() => handleRemoveCandidate(cand.numero_ced)}
                      className="p-1.5 text-red-700 hover:bg-red-100 rounded cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
