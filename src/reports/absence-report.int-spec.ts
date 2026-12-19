import { AssignmentStatus } from '@prisma/client';
import { createLocation, createParticipant, createShift } from '../../test/helpers/fixtures';
import { createFullTestContext, resetDatabase, TestContext } from '../../test/helpers/test-context';
import { ShiftCancellationService } from '../scheduling/shift-cancellation.service';
import { AbsenceReportService } from './absence-report.service';

/** Martes 25 de agosto de 2026, 12:00 hora del centro de México. */
const NOW = new Date('2026-08-25T18:00:00.000Z');
const MARTES = 1;
const SABADO = 5;

describe('Reporte de ausencias por turno (integración)', () => {
  let ctx: TestContext;
  let report: AbsenceReportService;
  let cancellation: ShiftCancellationService;

  beforeAll(async () => {
    ctx = await createFullTestContext();
    report = ctx.module.get(AbsenceReportService);
    cancellation = ctx.module.get(ShiftCancellationService);
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    ctx.time.setClock(() => NOW);
  });

  const encargado = { id: 'admin-1', name: 'Elena Mora' };
  const agosto = { year: 2026, month: 8 };

  async function escenario() {
    const location = await createLocation(ctx.prisma);
    const gente = await Promise.all(
      ['Ana López', 'Beto Ruiz', 'Carla Díaz'].map((nombre) =>
        createParticipant(ctx.prisma, location.id, nombre),
      ),
    );
    return { location, gente };
  }

  it('suma los lugares que le faltaron a cada turno para su cupo', async () => {
    const { location, gente } = await escenario();
    // Martes 4 de agosto (Semana 2: agosto empieza en sábado), 07:00 local:
    // cupo 3 y una baja, quedan 2.
    const shift = await createShift(ctx.prisma, location.id, {
      startsAt: new Date('2026-08-04T13:00:00.000Z'),
      participantIds: gente.map((p) => p.id),
    });
    await ctx.prisma.assignment.updateMany({
      where: { shiftId: shift.id, participantId: gente[0].id },
      data: { status: AssignmentStatus.CANCELLED, cancelReasonCode: 'enfermedad' },
    });
    // Martes 4, 09:00 local: completo, no suma.
    await createShift(ctx.prisma, location.id, {
      startsAt: new Date('2026-08-04T15:00:00.000Z'),
      participantIds: gente.map((p) => p.id),
    });

    const { months } = await report.absences(location.id, agosto, agosto);

    expect(months).toHaveLength(1);
    expect(months[0].label).toBe('Agosto 2026');
    expect(months[0].weeks[1].days[MARTES]).toMatchObject({
      date: '2026-08-04',
      hasShifts: true,
      absences: 1,
    });
    expect(months[0].total).toBe(1);
  });

  it('no cuenta los turnos que todavía no empiezan', async () => {
    const { location } = await escenario();
    // Sábado 29 de agosto, después de NOW: vacío, pero aún puede llenarse.
    await createShift(ctx.prisma, location.id, {
      startsAt: new Date('2026-08-29T13:00:00.000Z'),
    });

    const { months } = await report.absences(location.id, agosto, agosto);

    expect(months[0].weeks[4].days[SABADO]).toMatchObject({ hasShifts: false, absences: 0 });
    expect(months[0].total).toBe(0);
  });

  it('un turno cancelado por decisión no suma y sale en la lista', async () => {
    const { location, gente } = await escenario();
    const shift = await createShift(ctx.prisma, location.id, {
      startsAt: new Date('2026-08-08T13:00:00.000Z'),
      participantIds: [gente[0].id, gente[1].id],
    });
    await cancellation.cancel(
      location.id,
      [shift.id],
      { reasonCode: 'decision', reason: 'lluvia' },
      encargado,
    );

    const { months } = await report.absences(location.id, agosto, agosto);

    expect(months[0].total).toBe(0);
    expect(months[0].decisionCancellations).toEqual([
      {
        date: '2026-08-08',
        range: '07:00 a 09:00 am',
        reason: 'Decisión de los encargados · lluvia',
        assigned: 2,
      },
    ]);
  });

  it('uno cancelado porque no llegaron suma el cupo menos los que seguían', async () => {
    const { location, gente } = await escenario();
    // Sábado 8 de agosto, cupo 3 con dos asignados.
    const shift = await createShift(ctx.prisma, location.id, {
      startsAt: new Date('2026-08-08T13:00:00.000Z'),
      participantIds: [gente[0].id, gente[1].id],
    });
    await cancellation.cancel(location.id, [shift.id], { reasonCode: 'no_llegaron' }, encargado);

    const { months } = await report.absences(location.id, agosto, agosto);

    expect(months[0].weeks[1].days[SABADO].absences).toBe(1);
    expect(months[0].decisionCancellations).toHaveLength(0);
  });

  it('devuelve una tabla por mes, también para los meses sin turnos', async () => {
    const { location } = await escenario();

    const { months } = await report.absences(location.id, agosto, { year: 2026, month: 9 });

    expect(months.map((mes) => mes.label)).toEqual(['Agosto 2026', 'Septiembre 2026']);
    expect(months[1].total).toBe(0);
  });

  it('rechaza más de doce meses y un rango invertido', async () => {
    const { location } = await escenario();

    await expect(
      report.absences(location.id, { year: 2026, month: 1 }, { year: 2027, month: 1 }),
    ).rejects.toThrow(/máximo 12 meses/);
    await expect(
      report.absences(location.id, { year: 2026, month: 9 }, { year: 2026, month: 8 }),
    ).rejects.toThrow(/anterior/);
  });
});
