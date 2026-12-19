import { ShiftStatus } from '@prisma/client';
import { shiftCancelReasonCode } from '../scheduling/shift-cancellation.service';
import { type AbsenceShift, buildAbsenceMonth, shiftAbsences } from './absence-grid';

function turno(overrides: Partial<AbsenceShift> = {}): AbsenceShift {
  return {
    date: new Date(Date.UTC(2026, 11, 1)),
    status: ShiftStatus.FULL,
    range: '07:00 a 09:00 am',
    capacity: 3,
    cancelledReason: null,
    botCancellations: 0,
    occupying: 3,
    ...overrides,
  };
}

function cancelado(cancelledReason: string, overrides: Partial<AbsenceShift> = {}) {
  return turno({ status: ShiftStatus.CANCELLED, cancelledReason, ...overrides });
}

const LUNES = 0;
const MARTES = 1;

describe('shiftCancelReasonCode', () => {
  it('reconoce la etiqueta, con y sin detalle', () => {
    expect(shiftCancelReasonCode('No llegaron los participantes')).toBe('no_llegaron');
    expect(shiftCancelReasonCode('Decisión de los encargados · lluvia')).toBe('decision');
    expect(shiftCancelReasonCode('No se completó el mínimo de participantes · solo uno')).toBe(
      'sin_minimo',
    );
  });

  it('trata lo del bot como falta del mínimo', () => {
    expect(shiftCancelReasonCode('Sin personal suficiente')).toBe('sin_minimo');
  });

  it('un texto desconocido cuenta como decisión', () => {
    expect(shiftCancelReasonCode('Otra cosa')).toBe('decision');
    expect(shiftCancelReasonCode(null)).toBe('decision');
  });
});

describe('shiftAbsences', () => {
  it('un turno completo no suma', () => {
    expect(shiftAbsences(turno())).toBe(0);
  });

  it('un turno en pie suma los lugares que le faltaron para su cupo', () => {
    expect(shiftAbsences(turno({ occupying: 1 }))).toBe(2);
    expect(shiftAbsences(turno({ capacity: 4, occupying: 3 }))).toBe(1);
    // Más gente que cupo no da negativo.
    expect(shiftAbsences(turno({ occupying: 4 }))).toBe(0);
  });

  it('«No llegaron» suma el cupo menos los que seguían asignados', () => {
    expect(shiftAbsences(cancelado('No llegaron los participantes', { occupying: 2 }))).toBe(1);
  });

  it('«No se completó el mínimo» suma el cupo menos los que seguían asignados', () => {
    expect(
      shiftAbsences(cancelado('No se completó el mínimo de participantes', { occupying: 1 })),
    ).toBe(2);
  });

  it('lo del bot: sus bajas cuentan como asignados', () => {
    expect(
      shiftAbsences(cancelado('Sin personal suficiente', { botCancellations: 1, occupying: 0 })),
    ).toBe(2);
  });

  it('«Decisión de los encargados» no suma', () => {
    expect(shiftAbsences(cancelado('Decisión de los encargados · lluvia', { occupying: 0 }))).toBe(
      0,
    );
  });
});

describe('buildAbsenceMonth', () => {
  it('arma semanas de lunes a domingo: la primera y la última pueden ser cortas', () => {
    // Octubre de 2026 empieza en jueves: la Semana 1 es del jueves 1 al domingo 4.
    expect(buildAbsenceMonth(2026, 10, 'Octubre 2026', []).weeks.map((s) => s.label)).toEqual([
      'Semana 1 (01–04)',
      'Semana 2 (05–11)',
      'Semana 3 (12–18)',
      'Semana 4 (19–25)',
      'Semana 5 (26–31)',
    ]);
    // Noviembre de 2026 empieza en domingo: la Semana 1 tiene un solo día y hay seis semanas.
    expect(buildAbsenceMonth(2026, 11, 'Noviembre 2026', []).weeks.map((s) => s.label)).toEqual([
      'Semana 1 (01–01)',
      'Semana 2 (02–08)',
      'Semana 3 (09–15)',
      'Semana 4 (16–22)',
      'Semana 5 (23–29)',
      'Semana 6 (30–30)',
    ]);
    // Febrero de 2027 empieza en lunes y tiene 28 días: cuatro semanas completas.
    expect(buildAbsenceMonth(2027, 2, 'Febrero 2027', []).weeks).toHaveLength(4);
  });

  it('pone cada día bajo su día de la semana: el 1 de diciembre de 2026 es martes', () => {
    const { weeks } = buildAbsenceMonth(2026, 12, 'Diciembre 2026', []);
    expect(weeks[0].label).toBe('Semana 1 (01–06)');
    expect(weeks[0].days[MARTES].date).toBe('2026-12-01');
    // El lunes de la Semana 1 queda fuera del mes; el 7 ya es la Semana 2.
    expect(weeks[0].days[LUNES].date).toBeNull();
    expect(weeks[1].days[LUNES].date).toBe('2026-12-07');
    // La última semana: lunes 28 a jueves 31.
    expect(weeks[4].label).toBe('Semana 5 (28–31)');
    expect(weeks[4].days.filter((dia) => dia.date !== null)).toHaveLength(4);
  });

  it('distingue los días sin turnos de los días sin ausencias', () => {
    const { weeks } = buildAbsenceMonth(2026, 12, 'Diciembre 2026', [turno()]);
    expect(weeks[0].days[MARTES]).toMatchObject({ hasShifts: true, absences: 0 });
    expect(weeks[0].days[LUNES]).toMatchObject({ hasShifts: false, absences: 0 });
  });

  it('suma por día, por semana, por día de la semana y del mes', () => {
    const mes = buildAbsenceMonth(2026, 12, 'Diciembre 2026', [
      turno({ occupying: 2 }),
      turno({ occupying: 1 }),
      turno({ date: new Date(Date.UTC(2026, 11, 8)), occupying: 2 }),
      turno({ date: new Date(Date.UTC(2026, 11, 14)), capacity: 4, occupying: 0 }),
    ]);

    // Martes 1 (Semana 1), martes 8 (Semana 2) y lunes 14 (Semana 3).
    expect(mes.weeks[0].days[MARTES].absences).toBe(3);
    expect(mes.weeks[0].total).toBe(3);
    expect(mes.weeks[1].total).toBe(1);
    expect(mes.weeks[2].total).toBe(4);
    expect(mes.weekdayTotals[MARTES]).toBe(4);
    expect(mes.weekdayTotals[LUNES]).toBe(4);
    expect(mes.total).toBe(8);
  });

  it('lista aparte solo los turnos cancelados por decisión de los encargados', () => {
    const mes = buildAbsenceMonth(2026, 12, 'Diciembre 2026', [
      cancelado('Decisión de los encargados · lluvia', { occupying: 2 }),
      cancelado('No llegaron los participantes', { occupying: 1 }),
    ]);

    expect(mes.decisionCancellations).toEqual([
      {
        date: '2026-12-01',
        range: '07:00 a 09:00 am',
        reason: 'Decisión de los encargados · lluvia',
        assigned: 2,
      },
    ]);
    expect(mes.total).toBe(2);
  });
});
