'use client';

import { createContext } from 'react';

export const reportStatuses = {
  completada: 'Completadas', en_curso: 'En curso', atrasada: 'Inicio atrasado',
  incompleta: 'Incompletas', vencida: 'Vencidas', programada: 'Programadas por iniciar',
} as const;

export type ReportStatus = keyof typeof reportStatuses;
export function isReportStatus(value: string): value is ReportStatus {
  return Object.hasOwn(reportStatuses, value);
}

export const metricActions = ['patrols', 'completada', 'compliancePct', 'scanGpsPct', 'taskPct'] as const;
export type SummaryAction = typeof metricActions[number] | ReportStatus | 'site';
export const SummaryActions = createContext<((action: SummaryAction, siteId?: string) => void) | null>(null);
