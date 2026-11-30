import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Eye,
  FileSpreadsheet,
  FileText,
  Pencil,
  Search,
  Users,
} from 'lucide-react';
import {
  hasModificacionPermission,
  reviewCandidature,
} from '../../services/firestoreService';
import {
  Candidature,
  CandidatureModuleType,
  DEFAULT_MOVEMENT_NAME,
  ReviewStatus,
  UserProfile,
} from '../../types/electoral';
import {
  exportCandidatureToExcel,
  exportCandidatureToPdf,
} from '../../utils/exportReports';
import { buildOrderedSublistSlots } from '../../utils/validation';
import { CandidaturePreviewModal } from '../CandidaturePreviewModal';

interface CandidaturasViewProps {
  candidatures: Candidature[];
  currentUser: UserProfile;
  staffUids: string[];
  onEditCandidature: (c: Candidature) => void;
  onRefresh: () => void;
}

type StatusTab = 'TODAS' | 'OBSERVADA' | 'INCOMPLETA' | 'APROBADA' | 'PENDIENTE';

const MODULE_LABELS: Record<CandidatureModuleType, string> = {
  NACIONAL_PRESIDENCIA: 'Presidente y Vice',
  NACIONAL_SENADORES: 'Senadores Nacionales',
  NACIONAL_DIPUTADOS: 'Diputados Nacionales',
  NACIONAL_GOBERNACION: 'Gobernador y Junta Dptal.',
  ANR_NACIONAL_REGIONAL: 'Autoridades ANR',
  SECCIONAL_ANR: 'Seccionales ANR',
};

function getEffectiveStatus(c: Candidature): ReviewStatus {
  if (!c.isComplete || c.reviewStatus === 'INCOMPLETA') return 'INCOMPLETA';
  return c.reviewStatus;
}

function getStatusBadgeClasses(status: ReviewStatus): string {
  if (status === 'APROBADA') {
    return 'bg-emerald-100 text-emerald-800 border border-emerald-300';
  }
  if (status === 'OBSERVADA') {
    return 'bg-amber-100 text-amber-900 border border-amber-300';
  }
  if (status === 'INCOMPLETA') {
    return 'bg-red-100 text-red-800 border border-red-300';
  }
  return 'bg-slate-100 text-slate-700 border border-slate-300';
}

function getStatusLabel(status: ReviewStatus): string {
  if (status === 'APROBADA') return 'Aprobada';
  if (status === 'OBSERVADA') return 'Observada';
  if (status === 'INCOMPLETA') return 'Incompleta';
  return 'Pendiente';
}

export const CandidaturasView: React.FC<CandidaturasViewProps> = ({
  candidatures,
  currentUser,
  staffUids,
  onEditCandidature,
  onRefresh,
}) => {
  const [statusTab, setStatusTab] = useState<StatusTab>('TODAS');
  const [moduleFilter, setModuleFilter] = useState<string>('TODOS');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string>(candidatures[0]?.id || '');
  const [sublistFilterKey, setSublistFilterKey] = useState<string>('TODAS');
  const [reviewComment, setReviewComment] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);

  const counts = useMemo(() => {
    let observadas = 0;
    let incompletas = 0;
    let aprobadas = 0;
    let pendientes = 0;
    for (const c of candidatures) {
      const st = getEffectiveStatus(c);
      if (st === 'OBSERVADA') observadas++;
      else if (st === 'INCOMPLETA') incompletas++;
      else if (st === 'APROBADA') aprobadas++;
      else pendientes++;
    }
    return {
      total: candidatures.length,
      observadas,
      incompletas,
      aprobadas,
      pendientes,
    };
  }, [candidatures]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return candidatures.filter((c) => {
      const st = getEffectiveStatus(c);
      if (statusTab !== 'TODAS' && st !== statusTab) return false;
      if (moduleFilter !== 'TODOS' && c.moduleType !== moduleFilter) return false;
      if (!q) return true;
      return (
        c.title.toLowerCase().includes(q) ||
        (c.movementName || '').toLowerCase().includes(q) ||
        c.listNumber.toLowerCase().includes(q) ||
        c.departamento.toLowerCase().includes(q) ||
        c.seccional.toLowerCase().includes(q) ||
        (c.reviewComment || '').toLowerCase().includes(q)
      );
    });
  }, [candidatures, statusTab, moduleFilter, search]);

  const selected = useMemo(
    () => filtered.find((c) => c.id === selectedId) || filtered[0] || null,
    [filtered, selectedId]
  );

  useEffect(() => {
    setSublistFilterKey('TODAS');
    setReviewError(null);
    setReviewComment(selected?.reviewComment || '');
  }, [selected]);

  const selectedStatus: ReviewStatus | null = selected
    ? getEffectiveStatus(selected)
    : null;

  const canReview =
    currentUser.role === 'admin' ||
    (currentUser.role === 'revisor' && hasModificacionPermission(currentUser));

  const canEdit =
    Boolean(selected) &&
    hasModificacionPermission(currentUser) &&
    (currentUser.role === 'admin' ||
      (currentUser.role === 'operador' &&
        selected!.createdByUid === currentUser.uid &&
        selected!.reviewStatus !== 'APROBADA'));

  const handleReviewAction = async (status: ReviewStatus) => {
    if (!selected || !canReview) return;
    setReviewError(null);
    setReviewing(true);
    try {
      await reviewCandidature(selected, status, reviewComment, currentUser, staffUids);
      onRefresh();
    } catch (err) {
      setReviewError(
        err instanceof Error ? err.message : 'No se pudo actualizar el estado de revisión.'
      );
    } finally {
      setReviewing(false);
    }
  };

  const visibleSublists = useMemo(() => {
    if (!selected) return [];
    if (sublistFilterKey === 'TODAS') return selected.sublists;
    return selected.sublists.filter((s) => s.key === sublistFilterKey);
  }, [selected, sublistFilterKey]);

  const missingSublists = useMemo(() => {
    if (!selected) return [];
    return selected.sublists.filter((s) => s.candidates.length < s.requiredSeats);
  }, [selected]);

  return (
    <div className="space-y-5">
      {/* 3 Primary State Cards: Observadas (Amarillo), Incompletas (Rojo), Aprobadas (Verde) */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <button
          type="button"
          onClick={() =>
            setStatusTab((prev) => (prev === 'OBSERVADA' ? 'TODAS' : 'OBSERVADA'))
          }
          className={`text-left rounded-xl p-5 border-2 transition-all cursor-pointer ${
            statusTab === 'OBSERVADA'
              ? 'bg-amber-100 border-amber-500 shadow-sm'
              : 'bg-amber-50 border-amber-300 hover:border-amber-400'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold uppercase tracking-wider text-amber-900">
              Observadas
            </span>
            <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0" />
          </div>
          <p className="text-3xl font-extrabold font-mono tabular-nums text-amber-950 mt-2">
            {counts.observadas}
          </p>
          <p className="text-[11px] text-amber-800 mt-1 font-medium">
            Con observaciones o errores registrados en la carga
          </p>
        </button>

        <button
          type="button"
          onClick={() =>
            setStatusTab((prev) => (prev === 'INCOMPLETA' ? 'TODAS' : 'INCOMPLETA'))
          }
          className={`text-left rounded-xl p-5 border-2 transition-all cursor-pointer ${
            statusTab === 'INCOMPLETA'
              ? 'bg-red-100 border-red-500 shadow-sm'
              : 'bg-red-50 border-red-300 hover:border-red-400'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold uppercase tracking-wider text-red-900">
              Incompletas
            </span>
            <AlertOctagon className="w-5 h-5 text-red-700 shrink-0" />
          </div>
          <p className="text-3xl font-extrabold font-mono tabular-nums text-red-950 mt-2">
            {counts.incompletas}
          </p>
          <p className="text-[11px] text-red-800 mt-1 font-medium">
            Faltan nombres para completar la totalidad de escaños
          </p>
        </button>

        <button
          type="button"
          onClick={() =>
            setStatusTab((prev) => (prev === 'APROBADA' ? 'TODAS' : 'APROBADA'))
          }
          className={`text-left rounded-xl p-5 border-2 transition-all cursor-pointer ${
            statusTab === 'APROBADA'
              ? 'bg-emerald-100 border-emerald-500 shadow-sm'
              : 'bg-emerald-50 border-emerald-300 hover:border-emerald-400'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold uppercase tracking-wider text-emerald-900">
              Aprobadas
            </span>
            <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0" />
          </div>
          <p className="text-3xl font-extrabold font-mono tabular-nums text-emerald-950 mt-2">
            {counts.aprobadas}
          </p>
          <p className="text-[11px] text-emerald-800 mt-1 font-medium">
            Listas completas y aprobadas oficialmente
          </p>
        </button>
      </div>

      {/* Filter & Search Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar candidatura por título, lista, departamento, seccional u observación..."
            className="w-full pl-9 pr-3 py-2 border border-slate-300 rounded-lg text-xs focus:outline-none focus:ring-2 focus:ring-[#B91C1C]/20 focus:border-[#B91C1C]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={moduleFilter}
            onChange={(e) => setModuleFilter(e.target.value)}
            className="px-3 py-2 border border-slate-300 rounded-lg text-xs font-semibold bg-white"
          >
            <option value="TODOS">Todos los Módulos</option>
            <option value="NACIONAL_PRESIDENCIA">Presidente y Vice</option>
            <option value="NACIONAL_SENADORES">Senadores Nacionales</option>
            <option value="NACIONAL_DIPUTADOS">Diputados Nacionales</option>
            <option value="NACIONAL_GOBERNACION">Gobernador y Junta Dptal.</option>
            <option value="ANR_NACIONAL_REGIONAL">Autoridades ANR</option>
            <option value="SECCIONAL_ANR">Seccionales ANR</option>
          </select>

          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
            <button
              type="button"
              onClick={() => setStatusTab('TODAS')}
              className={`px-2.5 py-1.5 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap ${
                statusTab === 'TODAS'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Todas ({counts.total})
            </button>
            <button
              type="button"
              onClick={() => setStatusTab('OBSERVADA')}
              className={`px-2.5 py-1.5 text-xs font-bold rounded-md cursor-pointer whitespace-nowrap ${
                statusTab === 'OBSERVADA'
                  ? 'bg-amber-400 text-amber-950 shadow-sm'
                  : 'text-amber-800 hover:bg-amber-100'
              }`}
            >
              Observadas ({counts.observadas})
            </button>
            <button
              type="button"
              onClick={() => setStatusTab('INCOMPLETA')}
              className={`px-2.5 py-1.5 text-xs font-bold rounded-md cursor-pointer whitespace-nowrap ${
                statusTab === 'INCOMPLETA'
                  ? 'bg-red-600 text-white shadow-sm'
                  : 'text-red-700 hover:bg-red-100'
              }`}
            >
              Incompletas ({counts.incompletas})
            </button>
            <button
              type="button"
              onClick={() => setStatusTab('APROBADA')}
              className={`px-2.5 py-1.5 text-xs font-bold rounded-md cursor-pointer whitespace-nowrap ${
                statusTab === 'APROBADA'
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-emerald-700 hover:bg-emerald-100'
              }`}
            >
              Aprobadas ({counts.aprobadas})
            </button>
            {counts.pendientes > 0 && (
              <button
                type="button"
                onClick={() => setStatusTab('PENDIENTE')}
                className={`px-2.5 py-1.5 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap ${
                  statusTab === 'PENDIENTE'
                    ? 'bg-slate-800 text-white shadow-sm'
                    : 'text-slate-600 hover:bg-slate-200'
                }`}
              >
                Pendientes ({counts.pendientes})
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Master-Detail View */}
      {filtered.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-12 text-center text-sm text-slate-500">
          No existen candidaturas en el estado o filtro seleccionado.
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Master List */}
          <div className="lg:col-span-4 bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100 max-h-[820px] overflow-y-auto">
            {filtered.map((c) => {
              const st = getEffectiveStatus(c);
              const isSelected = selected?.id === c.id;
              const borderAccent =
                st === 'APROBADA'
                  ? 'border-l-4 border-l-emerald-500'
                  : st === 'OBSERVADA'
                    ? 'border-l-4 border-l-amber-400'
                    : st === 'INCOMPLETA'
                      ? 'border-l-4 border-l-red-500'
                      : 'border-l-4 border-l-slate-300';
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setSelectedId(c.id)}
                  className={`w-full text-left p-4 transition-colors cursor-pointer block ${borderAccent} ${
                    isSelected
                      ? st === 'APROBADA'
                        ? 'bg-emerald-50/60'
                        : st === 'OBSERVADA'
                          ? 'bg-amber-50/70'
                          : st === 'INCOMPLETA'
                            ? 'bg-red-50/60'
                            : 'bg-slate-50'
                      : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-xs font-bold text-slate-900 leading-snug">{c.title}</p>
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded shrink-0 ${getStatusBadgeClasses(st)}`}
                    >
                      {getStatusLabel(st)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[11px] font-mono text-slate-600 mt-1.5 tabular-nums">
                    <span>
                      {MODULE_LABELS[c.moduleType]} · Lista {c.listNumber} · v{c.versionNumber}
                    </span>
                    <span
                      className={`font-bold ${
                        c.isComplete ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {c.totalCandidates}/{c.requiredCandidates} esc.
                    </span>
                  </div>
                  {c.reviewComment && (
                    <p
                      className={`text-[11px] mt-1.5 line-clamp-2 ${
                        st === 'INCOMPLETA'
                          ? 'text-red-700'
                          : st === 'OBSERVADA'
                            ? 'text-amber-800'
                            : 'text-slate-500'
                      }`}
                    >
                      {c.reviewComment}
                    </p>
                  )}
                </button>
              );
            })}
          </div>

          {/* Detail Panel */}
          {selected && selectedStatus && (
            <div className="lg:col-span-8 bg-white border border-slate-200 rounded-xl p-5 space-y-5">
              {/* Header + Status Banner */}
              <div className="space-y-3 pb-4 border-b border-slate-200">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-[#B91C1C]">
                      {MODULE_LABELS[selected.moduleType]} · Lista {selected.listNumber} · v
                      {selected.versionNumber} · {selected.departamento || 'Nacional'}
                      {selected.seccional ? ` · ${selected.seccional}` : ''}
                    </p>
                    <h3 className="text-lg font-bold text-slate-900 mt-0.5">
                      {selected.title}
                    </h3>
                    <p className="text-xs text-slate-500 mt-0.5">
                      {selected.movementName || DEFAULT_MOVEMENT_NAME} · Cargado por{' '}
                      {selected.createdByName}
                    </p>
                  </div>

                  <span
                    className={`inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-lg shrink-0 ${getStatusBadgeClasses(selectedStatus)}`}
                  >
                    {selectedStatus === 'APROBADA' && <CheckCircle2 className="w-4 h-4" />}
                    {selectedStatus === 'OBSERVADA' && <AlertTriangle className="w-4 h-4" />}
                    {selectedStatus === 'INCOMPLETA' && <AlertOctagon className="w-4 h-4" />}
                    {selectedStatus === 'PENDIENTE' && <Clock className="w-4 h-4" />}
                    {getStatusLabel(selectedStatus).toUpperCase()} ({selected.totalCandidates}/
                    {selected.requiredCandidates})
                  </span>
                </div>

                {/* Color-coded State Explanation */}
                {selectedStatus === 'INCOMPLETA' && (
                  <div className="bg-red-50 border border-red-300 rounded-lg p-3.5 text-xs text-red-900 space-y-1.5">
                    <p className="font-bold flex items-center gap-1.5 text-red-800">
                      <AlertOctagon className="w-4 h-4 shrink-0" />
                      Candidatura Incompleta ({selected.totalCandidates}/
                      {selected.requiredCandidates} escaños cubiertos)
                    </p>
                    {missingSublists.length > 0 && (
                      <p className="text-red-800">
                        Sublistas con vacantes:{' '}
                        {missingSublists
                          .map((s) => `${s.label} (${s.candidates.length}/${s.requiredSeats})`)
                          .join(' · ')}
                      </p>
                    )}
                    {selected.reviewComment && (
                      <p className="text-red-900 font-medium">{selected.reviewComment}</p>
                    )}
                  </div>
                )}

                {selectedStatus === 'OBSERVADA' && (
                  <div className="bg-amber-50 border border-amber-300 rounded-lg p-3.5 text-xs text-amber-950 space-y-1">
                    <p className="font-bold flex items-center gap-1.5 text-amber-900">
                      <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
                      Candidatura Observada (se grabó con errores o alertas de validación)
                    </p>
                    <p className="text-amber-900">
                      {selected.reviewComment || 'Posee observaciones registradas.'}
                    </p>
                  </div>
                )}

                {selectedStatus === 'APROBADA' && (
                  <div className="bg-emerald-50 border border-emerald-300 rounded-lg p-3.5 text-xs text-emerald-900 flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                    <span>
                      <strong>Candidatura Aprobada Oficialmente</strong> · Todos los escaños (
                      {selected.totalCandidates}/{selected.requiredCandidates}) se encuentran
                      validados y aprobados.
                    </span>
                  </div>
                )}

                {/* Action Toolbar */}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {canEdit && (
                    <button
                      type="button"
                      onClick={() => onEditCandidature(selected)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#B91C1C] text-white text-xs font-semibold rounded-lg hover:bg-[#991B1B] cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                      Editar / Completar Lista
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setPreviewOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 bg-white text-slate-800 text-xs font-semibold rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Eye className="w-3.5 h-3.5 text-[#B91C1C]" />
                    Vista Previa
                  </button>
                  <button
                    type="button"
                    onClick={() => exportCandidatureToPdf(selected)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 bg-white text-slate-800 text-xs font-semibold rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <FileText className="w-3.5 h-3.5 text-[#B91C1C]" />
                    PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => exportCandidatureToExcel(selected)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 text-white text-xs font-semibold rounded-lg hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                    Excel
                  </button>
                </div>
              </div>

              {/* Reviewer Controls (when authorized) */}
              {canReview &&
                (selectedStatus !== 'APROBADA' || currentUser.role === 'admin') && (
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-3">
                    <p className="text-xs font-bold text-slate-800">
                      Gestión de Estado y Dictamen
                    </p>
                    <textarea
                      rows={2}
                      value={reviewComment}
                      onChange={(e) => setReviewComment(e.target.value)}
                      placeholder="Observación del revisor o detalle de dictamen..."
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-xs text-slate-900 focus:outline-none focus:border-[#B91C1C]"
                    />
                    {reviewError && (
                      <p className="text-xs text-red-700 font-medium">{reviewError}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={reviewing || !selected.isComplete}
                        onClick={() => void handleReviewAction('APROBADA')}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-emerald-600 text-white text-xs font-bold rounded-lg hover:bg-emerald-700 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Aprobar Candidatura
                      </button>
                      {selected.isComplete ? (
                        <button
                          type="button"
                          disabled={reviewing}
                          onClick={() => void handleReviewAction('OBSERVADA')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-amber-500 text-slate-950 text-xs font-bold rounded-lg hover:bg-amber-600 disabled:opacity-45 cursor-pointer whitespace-nowrap"
                        >
                          <AlertTriangle className="w-3.5 h-3.5" />
                          Marcar como Observada
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={reviewing}
                          onClick={() => void handleReviewAction('INCOMPLETA')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-red-600 text-white text-xs font-bold rounded-lg hover:bg-red-700 disabled:opacity-45 cursor-pointer whitespace-nowrap"
                        >
                          <AlertOctagon className="w-3.5 h-3.5" />
                          Guardar Nota en Incompleta
                        </button>
                      )}
                    </div>
                  </div>
                )}

              {/* Sublists & Candidates Table */}
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                    <Users className="w-4 h-4 text-[#B91C1C]" />
                    Detalle de Escaños ({selected.totalCandidates}/{selected.requiredCandidates})
                  </h4>
                  {selected.sublists.length > 1 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setSublistFilterKey('TODAS')}
                        className={`px-2.5 py-1 rounded-md border text-[11px] font-semibold cursor-pointer ${
                          sublistFilterKey === 'TODAS'
                            ? 'border-[#B91C1C] bg-red-50 text-[#B91C1C]'
                            : 'border-slate-200 bg-white text-slate-600'
                        }`}
                      >
                        Todas ({selected.sublists.length})
                      </button>
                      {selected.sublists.map((sub) => (
                        <button
                          key={sub.key}
                          type="button"
                          onClick={() => setSublistFilterKey(sub.key)}
                          className={`px-2.5 py-1 rounded-md border text-[11px] font-semibold cursor-pointer truncate max-w-[200px] ${
                            sublistFilterKey === sub.key
                              ? 'border-[#B91C1C] bg-red-50 text-[#B91C1C]'
                              : 'border-slate-200 bg-white text-slate-600'
                          }`}
                        >
                          {sub.label} ({sub.candidates.length}/{sub.requiredSeats})
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {visibleSublists.map((sub) => {
                  const orderedSlots = buildOrderedSublistSlots(sub, {
                    moduleType: selected.moduleType,
                    departamento: selected.departamento,
                    seccional: selected.seccional,
                  });
                  return (
                    <div key={sub.key} className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs font-bold text-slate-800">
                        <span>{sub.label}</span>
                        <span
                          className={`font-mono tabular-nums ${
                            sub.candidates.length === sub.requiredSeats
                              ? 'text-emerald-700'
                              : 'text-red-700'
                          }`}
                        >
                          {sub.candidates.length}/{sub.requiredSeats}
                        </span>
                      </div>
                      <div className="overflow-x-auto border border-slate-200 rounded-lg">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead>
                            <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                              <th className="py-1.5 px-2.5 w-24">Orden</th>
                              <th className="py-1.5 px-2.5">Nombres y Apellidos</th>
                              <th className="py-1.5 px-2.5">Cédula de Identidad</th>
                              <th className="py-1.5 px-2.5">Teléfono</th>
                              <th className="py-1.5 px-2.5">Observación</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {orderedSlots.map((slot) => {
                              const hasObs =
                                !slot.isEmpty && slot.observacion !== 'Sin observación';
                              return (
                                <tr
                                  key={`${sub.key}-${slot.orden}`}
                                  className={
                                    slot.isEmpty
                                      ? 'bg-red-50/40 text-red-700'
                                      : hasObs
                                        ? 'bg-amber-50/60'
                                        : ''
                                  }
                                >
                                  <td className="py-1.5 px-2.5 font-mono font-bold tabular-nums">
                                    #{slot.orden}
                                  </td>
                                  <td
                                    className={`py-1.5 px-2.5 ${
                                      slot.isEmpty
                                        ? 'italic font-medium text-red-700'
                                        : 'font-medium text-slate-900'
                                    }`}
                                  >
                                    {slot.fullName}
                                  </td>
                                  <td className="py-1.5 px-2.5 font-mono tabular-nums">
                                    {slot.cedula}
                                  </td>
                                  <td className="py-1.5 px-2.5 font-mono text-slate-700">
                                    {slot.telefono}
                                  </td>
                                  <td
                                    className={`py-1.5 px-2.5 ${
                                      slot.isEmpty
                                        ? 'italic text-red-700'
                                        : hasObs
                                          ? 'text-amber-900 font-semibold'
                                          : 'text-slate-700'
                                    }`}
                                  >
                                    {slot.observacion}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {previewOpen && selected && (
        <CandidaturePreviewModal
          candidature={selected}
          editable={false}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </div>
  );
};
