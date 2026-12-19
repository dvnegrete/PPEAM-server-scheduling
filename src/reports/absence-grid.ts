import { ShiftStatus } from '@prisma/client';
import { shiftCancelReasonCode } from '../scheduling/shift-cancellation.service';

/**
 * Cuadrícula del reporte de ausencias: semanas del mes por días de la semana.
 *
 * Funciones puras, sin BD, para que la regla de qué cuenta como ausencia se
 * pueda probar caso por caso.
 */

/** Lo que el reporte necesita de un turno; los conteos ya vienen hechos. */
export interface AbsenceShift {
  /** Fecha local del turno a medianoche UTC, como `Shift.date`. */
  date: Date;
  status: ShiftStatus;
  /** «07:00 a 09:00 am», ya redactado. */
  range: string;
  capacity: number;
  cancelledReason: string | null;
  /** Bajas de participantes, sin las que puso el bot al cancelar el turno. */
  personalCancellations: number;
  /** Bajas que puso el bot: esa gente estaba, no faltó. */
  botCancellations: number;
  /** Asignados que siguen en pie (ASSIGNED o CONFIRMED). */
  occupying: number;
}

export interface AbsenceCell {
  /** AAAA-MM-DD; `null` si ese día de la semana no cae en esta semana del mes. */
  date: string | null;
  hasShifts: boolean;
  absences: number;
}

export interface AbsenceWeek {
  week: number;
  /** «Semana 1 (01–07)» */
  label: string;
  /** Lunes a domingo. */
  days: AbsenceCell[];
  total: number;
}

export interface DecisionCancellation {
  date: string;
  range: string;
  reason: string;
  assigned: number;
}

export interface AbsenceMonth {
  year: number;
  month: number;
  label: string;
  weeks: AbsenceWeek[];
  /** Lunes a domingo. */
  weekdayTotals: number[];
  total: number;
  /** Turnos cancelados por decisión de los encargados: no cuentan como ausencias. */
  decisionCancellations: DecisionCancellation[];
}

/**
 * Cuántas ausencias aporta un turno.
 *
 * - Turno en pie: las bajas de participantes.
 * - Cancelado porque no llegaron: las bajas más todos los que seguían
 *   asignados, porque ninguno llegó.
 * - Cancelado porque no se completó el mínimo (también lo del bot): los
 *   lugares que faltaron. Las bajas previas ya son lugares que faltaron, así
 *   que no se suman aparte; las del bot cuentan como presentes.
 * - Cancelado por decisión de los encargados: nada.
 */
export function shiftAbsences(shift: AbsenceShift): number {
  if (shift.status !== ShiftStatus.CANCELLED) return shift.personalCancellations;

  switch (shiftCancelReasonCode(shift.cancelledReason)) {
    case 'no_llegaron':
      return shift.personalCancellations + shift.occupying;
    case 'sin_minimo':
      return Math.max(0, shift.capacity - shift.occupying - shift.botCancellations);
    default:
      return 0;
  }
}

/** Lunes = 0 … domingo = 6. */
function mondayFirst(date: Date): number {
  return (date.getUTCDay() + 6) % 7;
}

function dayKey(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function buildAbsenceMonth(
  year: number,
  month: number,
  label: string,
  shifts: AbsenceShift[],
): AbsenceMonth {
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  const byDay = new Map<number, { hasShifts: boolean; absences: number }>();
  const decisionCancellations: DecisionCancellation[] = [];

  for (const shift of shifts) {
    const day = shift.date.getUTCDate();
    const acumulado = byDay.get(day) ?? { hasShifts: false, absences: 0 };
    acumulado.hasShifts = true;
    acumulado.absences += shiftAbsences(shift);
    byDay.set(day, acumulado);

    if (
      shift.status === ShiftStatus.CANCELLED &&
      shiftCancelReasonCode(shift.cancelledReason) === 'decision'
    ) {
      decisionCancellations.push({
        date: dayKey(year, month, day),
        range: shift.range,
        reason: shift.cancelledReason ?? 'Decisión de los encargados',
        assigned: shift.occupying,
      });
    }
  }

  const weeks: AbsenceWeek[] = [];
  const weekdayTotals = [0, 0, 0, 0, 0, 0, 0];

  for (let week = 1; (week - 1) * 7 < daysInMonth; week += 1) {
    const first = (week - 1) * 7 + 1;
    const last = Math.min(week * 7, daysInMonth);
    const days: AbsenceCell[] = Array.from({ length: 7 }, () => ({
      date: null,
      hasShifts: false,
      absences: 0,
    }));
    let total = 0;

    for (let day = first; day <= last; day += 1) {
      const weekday = mondayFirst(new Date(Date.UTC(year, month - 1, day)));
      const datos = byDay.get(day) ?? { hasShifts: false, absences: 0 };
      days[weekday] = { date: dayKey(year, month, day), ...datos };
      total += datos.absences;
      weekdayTotals[weekday] += datos.absences;
    }

    weeks.push({
      week,
      label: `Semana ${week} (${String(first).padStart(2, '0')}–${String(last).padStart(2, '0')})`,
      days,
      total,
    });
  }

  decisionCancellations.sort((a, b) => a.date.localeCompare(b.date));

  return {
    year,
    month,
    label,
    weeks,
    weekdayTotals,
    total: weekdayTotals.reduce((suma, valor) => suma + valor, 0),
    decisionCancellations,
  };
}
