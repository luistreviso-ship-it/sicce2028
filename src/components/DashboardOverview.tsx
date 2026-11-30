import React, { useMemo } from 'react';
import {
  FileCheck2,
  ArrowRight,
  Database,
  BarChart3,
  ClipboardCheck,
  Layers,
} from 'lucide-react';
import {
  AppRoute,
  Candidature,
  CandidatureModuleType,
  PadronRecord,
} from '../types/electoral';

interface DashboardOverviewProps {
  padronCatalog: PadronRecord[];
  padronTotalCount?: number;
  candidatures: Candidature[];
  onNavigate: (route: AppRoute) => void;
}

const MODULE_LABELS: Record<CandidatureModuleType, string> = {
  NACIONAL_PRESIDENCIA: 'Presidente y Vicepresidente',
  NACIONAL_SENADORES: 'Senadores Nacionales',
  NACIONAL_DIPUTADOS: 'Diputados Nacionales',
  NACIONAL_GOBERNACION: 'Gobernador y Junta Dptal.',
  ANR_NACIONAL_REGIONAL: 'Autoridades Partidarias ANR',
  SECCIONAL_ANR: 'Seccionales ANR',
};

export const DashboardOverview: React.FC<DashboardOverviewProps> = ({
  padronCatalog,
  padronTotalCount,
  candidatures,
  onNavigate,
}) => {
  const stats = useMemo(() => {
    const total = candidatures.length;
    const completas = candidatures.filter((c) => c.isComplete).length;
    const incompletas = candidatures.filter(
      (c) => !c.isComplete || c.reviewStatus === 'INCOMPLETA'
    ).length;
    const aprobadas = candidatures.filter((c) => c.reviewStatus === 'APROBADA').length;
    const pendientes = candidatures.filter(
      (c) => c.isComplete && c.reviewStatus === 'PENDIENTE'
    ).length;
    const observadas = candidatures.filter(
      (c) => c.isComplete && c.reviewStatus === 'OBSERVADA'
    ).length;

    const totalCandidatos = candidatures.reduce((sum, c) => sum + c.totalCandidates, 0);
    const totalRequeridos = candidatures.reduce((sum, c) => sum + c.requiredCandidates, 0);
    const coberturaPct =
      totalRequeridos > 0 ? Math.round((totalCandidatos / totalRequeridos) * 100) : 0;

    let candidatosConTelefono = 0;
    candidatures.forEach((c) => {
      c.sublists.forEach((s) => {
        s.candidates.forEach((cand) => {
          if (cand.telefono && cand.telefono.trim().length > 0) {
            candidatosConTelefono++;
          }
        });
      });
    });

    const moduleRows = (Object.keys(MODULE_LABELS) as CandidatureModuleType[]).map((mod) => {
      const items = candidatures.filter((c) => c.moduleType === mod);
      const loaded = items.reduce((s, c) => s + c.totalCandidates, 0);
      const required = items.reduce((s, c) => s + c.requiredCandidates, 0);
      return {
        moduleType: mod,
        label: MODULE_LABELS[mod],
        total: items.length,
        completas: items.filter((c) => c.isComplete).length,
        incompletas: items.filter((c) => !c.isComplete).length,
        loaded,
        required,
      };
    });

    const listRows = ['A', 'B', 'C', 'D'].map((list) => {
      const items = candidatures.filter((c) => c.listNumber === list);
      return {
        list,
        total: items.length,
        candidatos: items.reduce((s, c) => s + c.totalCandidates, 0),
      };
    });

    const deptMap = new Map<
      string,
      { departamento: string; total: number; completas: number; incompletas: number; candidatos: number }
    >();
    candidatures.forEach((c) => {
      const key = c.departamento || 'Nacional';
      const prev = deptMap.get(key) || {
        departamento: key,
        total: 0,
        completas: 0,
        incompletas: 0,
        candidatos: 0,
      };
      prev.total += 1;
      if (c.isComplete) prev.completas += 1;
      else prev.incompletas += 1;
      prev.candidatos += c.totalCandidates;
      deptMap.set(key, prev);
    });

    const deptRows = Array.from(deptMap.values()).sort((a, b) => b.total - a.total);

    return {
      total,
      completas,
      incompletas,
      aprobadas,
      pendientes,
      observadas,
      totalCandidatos,
      totalRequeridos,
      coberturaPct,
      candidatosConTelefono,
      moduleRows,
      listRows,
      deptRows,
    };
  }, [candidatures]);

  const padronCount = padronTotalCount ?? padronCatalog.length;

  return (
    <div className="space-y-6">
      {/* Top KPI Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Candidaturas Cargadas</p>
          <p className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
            {stats.total}
          </p>
          <p className="text-xs text-slate-500 mt-1 tabular-nums">
            <span className="text-emerald-700 font-semibold">{stats.completas} completas</span>
            {' · '}
            <span className="text-red-700 font-semibold">{stats.incompletas} incompletas</span>
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Estado de Revisión</p>
          <p className="text-2xl font-bold font-mono tabular-nums text-emerald-700 mt-1">
            {stats.aprobadas}{' '}
            <span className="text-xs font-sans font-normal text-slate-500">aprobadas</span>
          </p>
          <p className="text-xs text-slate-500 mt-1 tabular-nums">
            <span className="text-amber-700 font-semibold">{stats.observadas} observadas</span>
            {' · '}
            <span className="text-red-700 font-semibold">{stats.incompletas} incompletas</span>
            {stats.pendientes > 0 ? ` · ${stats.pendientes} pendientes` : ''}
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Escaños Postulados</p>
          <p className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
            {stats.totalCandidatos}{' '}
            <span className="text-sm font-normal text-slate-500">/ {stats.totalRequeridos}</span>
          </p>
          <p className="text-xs text-slate-500 mt-1 tabular-nums">
            {stats.coberturaPct}% cobertura · {stats.candidatosConTelefono} con teléfono
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Base PadronANR</p>
          <p className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
            {padronCount.toLocaleString('es-PY')}
          </p>
          <p className="text-xs text-slate-500 mt-1 tabular-nums">
            afiliados indexados por cédula
          </p>
        </div>
      </div>

      {/* Candidatures Statistics Breakdown */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200">
          <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-[#B91C1C]" />
            Estadísticas por Módulo, Lista y Departamento
          </h2>
          <span className="text-xs text-slate-500 font-mono tabular-nums">
            {stats.total} listas · {stats.totalCandidatos} candidatos
          </span>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* By Module */}
          <div className="lg:col-span-7 overflow-x-auto border border-slate-200 rounded-lg">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="py-2 px-3">Módulo Electoral</th>
                  <th className="py-2 px-3 text-right">Listas</th>
                  <th className="py-2 px-3 text-right">Completas</th>
                  <th className="py-2 px-3 text-right">Incompletas</th>
                  <th className="py-2 px-3 text-right">Candidatos</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {stats.moduleRows.map((row) => (
                  <tr key={row.moduleType} className="hover:bg-slate-50/70">
                    <td className="py-2 px-3 font-medium text-slate-900">{row.label}</td>
                    <td className="py-2 px-3 text-right font-mono font-bold tabular-nums">
                      {row.total}
                    </td>
                    <td className="py-2 px-3 text-right font-mono text-emerald-700 tabular-nums">
                      {row.completas}
                    </td>
                    <td className="py-2 px-3 text-right font-mono text-red-700 tabular-nums">
                      {row.incompletas}
                    </td>
                    <td className="py-2 px-3 text-right font-mono text-slate-700 tabular-nums">
                      {row.loaded}/{row.required}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* By Lista & By Department */}
          <div className="lg:col-span-5 space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {stats.listRows.map((lr) => (
                <div
                  key={lr.list}
                  className="border border-slate-200 rounded-lg p-3 bg-slate-50/60"
                >
                  <p className="text-xs font-bold text-[#B91C1C]">Lista {lr.list}</p>
                  <p className="text-lg font-mono font-bold text-slate-900 tabular-nums mt-0.5">
                    {lr.total}
                  </p>
                  <p className="text-[11px] text-slate-500 tabular-nums">
                    {lr.candidatos} cand.
                  </p>
                </div>
              ))}
            </div>

            {stats.deptRows.length === 0 ? (
              <p className="text-xs text-slate-500 border border-slate-200 rounded-lg p-3">
                Sin candidaturas registradas por departamento todavía.
              </p>
            ) : (
              <div className="max-h-40 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100 text-xs">
                {stats.deptRows.map((dr) => (
                  <div
                    key={dr.departamento}
                    className="px-3 py-2 flex items-center justify-between gap-2"
                  >
                    <span className="font-medium text-slate-900 truncate">
                      {dr.departamento}
                    </span>
                    <span className="font-mono text-slate-700 tabular-nums shrink-0">
                      {dr.total} listas ({dr.candidatos} cand.)
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Quick Access Bar */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <button
          type="button"
          onClick={() => onNavigate('candidaturas')}
          className="bg-white border border-slate-200 rounded-xl p-4 text-left hover:border-slate-300 transition-colors flex items-center justify-between gap-3 cursor-pointer"
        >
          <div className="flex items-center gap-3">
            <Layers className="w-5 h-5 text-[#B91C1C] shrink-0" />
            <div>
              <p className="text-xs font-bold text-slate-900">Candidaturas</p>
              <p className="text-[11px] text-slate-500">Observadas, Incompletas y Aprobadas</p>
            </div>
          </div>
          <ArrowRight className="w-4 h-4 text-slate-400 shrink-0" />
        </button>

        <button
          type="button"
          onClick={() => onNavigate('fiscalizacion')}
          className="bg-white border border-slate-200 rounded-xl p-4 text-left hover:border-slate-300 transition-colors flex items-center justify-between gap-3 cursor-pointer"
        >
          <div className="flex items-center gap-3">
            <ClipboardCheck className="w-5 h-5 text-[#B91C1C] shrink-0" />
            <div>
              <p className="text-xs font-bold text-slate-900">Fiscalización Tribunal</p>
              <p className="text-[11px] text-slate-500">Checklist documental y recibo</p>
            </div>
          </div>
          <ArrowRight className="w-4 h-4 text-slate-400 shrink-0" />
        </button>

        <button
          type="button"
          onClick={() => onNavigate('reportes')}
          className="bg-white border border-slate-200 rounded-xl p-4 text-left hover:border-slate-300 transition-colors flex items-center justify-between gap-3 cursor-pointer"
        >
          <div className="flex items-center gap-3">
            <FileCheck2 className="w-5 h-5 text-slate-700 shrink-0" />
            <div>
              <p className="text-xs font-bold text-slate-900">Reportes e Informes</p>
              <p className="text-[11px] text-slate-500">Nóminas, recibos y Excel</p>
            </div>
          </div>
          <ArrowRight className="w-4 h-4 text-slate-400 shrink-0" />
        </button>

        <button
          type="button"
          onClick={() => onNavigate('padron')}
          className="bg-white border border-slate-200 rounded-xl p-4 text-left hover:border-slate-300 transition-colors flex items-center justify-between gap-3 cursor-pointer"
        >
          <div className="flex items-center gap-3">
            <Database className="w-5 h-5 text-slate-700 shrink-0" />
            <div>
              <p className="text-xs font-bold text-slate-900">Base PadronANR</p>
              <p className="text-[11px] text-slate-500">Consulta de padrón (solo lectura)</p>
            </div>
          </div>
          <ArrowRight className="w-4 h-4 text-slate-400 shrink-0" />
        </button>
      </div>
    </div>
  );
};
