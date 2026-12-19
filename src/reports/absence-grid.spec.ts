import { ShiftStatus } from '@prisma/client';
import { shiftCancelReasonCode } from '../scheduling/shift-cancellation.service';
import { type AbsenceShift, buildAbsenceMonth, shiftAbsences } from './absence-grid';

function turno(overrides: Partial<AbsenceShift> = {}): AbsenceShift {
  return {
    date: new Date(Date.UTC(2026, 11, 1)),
    status: ShiftStatus.OPEN,
    range: '07:00 a 09:00 am',
    capacity: 3,
    cancelledReason: null,
    personalCancellations: 0,
    botCancellations: 0,
    occupying: 3,
    ...overrides,
  };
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
  it('en un turno en pie cuenta las bajas de participantes', () => {
    expect(shiftAbsences(turno({ personalCancellations: 2, occupying: 1 }))).toBe(2);
  });

  it('«No llegaron» suma las bajas y a todos los asignados', () => {
    expect(
      shiftAbsences(
        turno({
          status: ShiftStatus.CANCELLED,
          cancelledReason: 'No llegaron los participantes',
          personalCancellations: 1,
          occupying: 2,
        }),
      ),
    ).toBe(3);
  });

  it('«No se completó el mínimo» suma los lugares que faltaron, sin contar dos veces', () => {
    expect(
      shiftAbsences(
        turno({
          status: ShiftStatus.CANCELLED,
          cancelledReason: 'No se completó el mínimo de participantes',
          personalCancellations: 1,
          occupying: 1,
        }),
      ),
    ).toBe(2);
  });

  it('lo del bot: sus bajas cuentan como presentes', () => {
    expect(
      shiftAbsences(
        turno({
          status: ShiftStatus.CANCELLED,
          cancelledReason: 'Sin personal suficiente',
          botCancellations: 1,
          occupying: 0,
        }),
      ),
    ).toBe(2);
  });

  it('«Decisión de los encargados» no suma', () => {
    expect(
      shiftAbsences(
        turno({
          status: ShiftStatus.CANCELLED,
          cancelledReason: 'Decisión de los encargados · lluvia',
          personalCancellations: 1,
        }),
      ),
    ).toBe(0);
  });
});

describe('buildAbsenceMonth', () => {
  it('arma las semanas por día del mes, con la última parcial', () => {
    const diciembre = buildAbsenceMonth(2026, 12, 'Diciembre 2026', []);
    expect(diciembre.weeks.map((semana) => semana.label)).toEqual([
      'Semana 1 (01–07)',
      'Semana 2 (08–14)',
      'Semana 3 (15–21)',
      'Semana 4 (22–28)',
      'Semana 5 (29–31)',
    ]);

    // Febrero de 2026 tiene 28 días: cuatro semanas exactas.
    expect(buildAbsenceMonth(2026, 2, 'Febrero 2026', []).weeks).toHaveLength(4);
    expect(buildAbsenceMonth(2026, 11, 'Noviembre 2026', []).weeks[4].label).toBe(
      'Semana 5 (29–30)',
    );
  });

  it('pone cada día bajo su día de la semana: el 1 de diciembre de 2026 es martes', () => {
    const { weeks } = buildAbsenceMonth(2026, 12, 'Diciembre 2026', []);
    expect(weeks[0].days[MARTES].date).toBe('2026-12-01');
    // El lunes de la Semana 1 es el 7, no el 30 de noviembre.
    expect(weeks[0].days[LUNES].date).toBe('2026-12-07');
    // La Semana 5 tiene solo martes 29, miércoles 30 y jueves 31.
    expect(weeks[4].days.filter((dia) => dia.date !== null)).toHaveLength(3);
    expect(weeks[4].days[LUNES].date).toBeNull();
  });

  it('distingue los días sin turnos de los días sin ausencias', () => {
    const { weeks } = buildAbsenceMonth(2026, 12, 'Diciembre 2026', [turno()]);
    expect(weeks[0].days[MARTES]).toMatchObject({ hasShifts: true, absences: 0 });
    expect(weeks[0].days[LUNES]).toMatchObject({ hasShifts: false, absences: 0 });
  });

  it('suma por día, por semana, por día de la semana y del mes', () => {
    const mes = buildAbsenceMonth(2026, 12, 'Diciembre 2026', [
      turno({ personalCancellations: 1 }),
      turno({ personalCancellations: 2 }),
      turno({ date: new Date(Date.UTC(2026, 11, 8)), personalCancellations: 1 }),
      turno({ date: new Date(Date.UTC(2026, 11, 14)), personalCancellations: 4 }),
    ]);

    expect(mes.weeks[0].days[MARTES].absences).toBe(3);
    expect(mes.weeks[0].total).toBe(3);
    expect(mes.weeks[1].total).toBe(5);
    expect(mes.weekdayTotals[MARTES]).toBe(4);
    expect(mes.weekdayTotals[LUNES]).toBe(4);
    expect(mes.total).toBe(8);
  });

  it('lista aparte solo los turnos cancelados por decisión de los encargados', () => {
    const mes = buildAbsenceMonth(2026, 12, 'Diciembre 2026', [
      turno({
        status: ShiftStatus.CANCELLED,
        cancelledReason: 'Decisión de los encargados · lluvia',
        occupying: 2,
      }),
      turno({
        status: ShiftStatus.CANCELLED,
        cancelledReason: 'No llegaron los participantes',
        occupying: 2,
      }),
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
