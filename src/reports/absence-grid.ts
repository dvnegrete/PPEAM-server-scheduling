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
  /** Bajas que puso el bot al cancelar el turno: esa gente estaba, no faltó. */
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
  /** «Semana 1 (01–04)»: de lunes a domingo, la primera y la última pueden ser cortas. */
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
 * Cuántos lugares le faltaron a un turno: su cupo menos quienes lo tenían.
 *
 * Las cancelaciones de participantes no se cuentan aquí (van en otro reporte);
 * solo importa si el turno llegó a su cupo.
 *
 * - Turno en pie: cupo − asignados.
 * - Cancelado porque no llegaron o porque no se completó el mínimo (también lo
 *   del bot): cupo − los que seguían asignados. Las bajas que puso el bot
 *   cuentan como asignados, porque esa gente estaba.
 * - Cancelado por decisión de los encargados: nada.
 */
export function shiftAbsences(shift: AbsenceShift): number {
  if (shift.status !== ShiftStatus.CANCELLED) {
    return Math.max(0, shift.capacity - shift.occupying);
  }
  if (shiftCancelReasonCode(shift.cancelledReason) === 'decision') return 0;
  return Math.max(0, shift.capacity - shift.occupying - shift.botCancellations);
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

  // Semanas de calendario, de lunes a domingo, como en el Tablero: la primera
  // va del día 1 al primer domingo (de 1 a 7 días) y la última, del último
  // lunes al fin de mes.
  let first = 1;
  for (let week = 1; first <= daysInMonth; week += 1) {
    const weekdayOfFirst = mondayFirst(new Date(Date.UTC(year, month - 1, first)));
    const last = Math.min(first + (6 - weekdayOfFirst), daysInMonth);
    const days: AbsenceCell[] = Array.from({ length: 7 }, () => ({
      date: null,
      hasShifts: false,
      absences: 0,
    }));
    let total = 0;

    for (let day = first; day <= last; day += 1) {
      const weekday = weekdayOfFirst + (day - first);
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
    first = last + 1;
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
