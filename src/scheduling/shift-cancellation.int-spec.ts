import { AssignmentStatus, ShiftStatus } from '@prisma/client';
import { createLocation, createParticipant, createShift } from '../../test/helpers/fixtures';
import { createFullTestContext, resetDatabase, TestContext } from '../../test/helpers/test-context';
import { AUDIT_ACTIONS } from '../audit/audit.service';
import { DOMAIN_EVENTS } from '../events/domain-events';
import { ShiftCancellationService } from './shift-cancellation.service';

/** Martes 25 de agosto de 2026, 12:00 hora del centro de México. */
const NOW = new Date('2026-08-25T18:00:00.000Z');

describe('Cancelar y reactivar turnos completos desde el panel (integración)', () => {
  let ctx: TestContext;
  let service: ShiftCancellationService;

  beforeAll(async () => {
    ctx = await createFullTestContext();
    service = ctx.module.get(ShiftCancellationService);
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    ctx.time.setClock(() => NOW);
  });

  const encargado = { id: 'admin-1', name: 'Elena Mora' };

  async function escenario() {
    const location = await createLocation(ctx.prisma);
    const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
    const beto = await createParticipant(ctx.prisma, location.id, 'Beto Ruiz');
    const futuro = await createShift(ctx.prisma, location.id, {
      startsAt: new Date('2026-08-29T15:00:00.000Z'),
      capacity: 2,
      participantIds: [ana.id, beto.id],
    });
    const otro = await createShift(ctx.prisma, location.id, {
      startsAt: new Date('2026-08-29T17:00:00.000Z'),
      startMinute: 11 * 60,
      endMinute: 13 * 60,
      capacity: 2,
      participantIds: [ana.id],
    });
    const pasado = await createShift(ctx.prisma, location.id, {
      startsAt: new Date('2026-08-22T15:00:00.000Z'),
      capacity: 2,
      participantIds: [beto.id],
    });
    return { location, ana, beto, futuro, otro, pasado };
  }

  it('cancela varios turnos, incluido uno pasado, sin tocar a su gente ni avisar', async () => {
    const { location, futuro, otro, pasado } = await escenario();
    const avisos = jest.fn();
    ctx.events.on(DOMAIN_EVENTS.SHIFT_CANCELLED, avisos);

    const resultado = await service.cancel(
      location.id,
      [futuro.id, otro.id, pasado.id],
      { reasonCode: 'decision', reason: 'lluvia' },
      encargado,
    );

    ctx.events.off(DOMAIN_EVENTS.SHIFT_CANCELLED, avisos);
    expect(resultado).toEqual({ cancelled: 3, alreadyCancelled: 0 });
    expect(avisos).not.toHaveBeenCalled();

    const turno = await ctx.prisma.shift.findUniqueOrThrow({ where: { id: futuro.id } });
    expect(turno.status).toBe(ShiftStatus.CANCELLED);
    expect(turno.cancelledReason).toBe('Decisión de los encargados · lluvia');
    expect(turno.cancelledAt).toEqual(NOW);

    // Nadie cuenta como cancelación personal.
    expect(
      await ctx.prisma.assignment.count({ where: { status: AssignmentStatus.CANCELLED } }),
    ).toBe(0);

    const logs = await ctx.prisma.auditLog.findMany({
      where: { action: AUDIT_ACTIONS.SHIFT_CANCELLED },
    });
    expect(logs).toHaveLength(3);
    const delPasado = logs.find((log) => log.entityId === pasado.id)!;
    expect(delPasado.actorName).toBe('Elena Mora');
    expect(delPasado.metadata).toMatchObject({
      shiftId: pasado.id,
      reasonCode: 'decision',
      detail: 'lluvia',
      assigned: 1,
      late: true,
    });
  });

  it('omite los turnos que ya estaban cancelados', async () => {
    const { location, futuro, otro } = await escenario();
    await service.cancel(location.id, [futuro.id], { reasonCode: 'sin_minimo' }, encargado);

    const resultado = await service.cancel(
      location.id,
      [futuro.id, otro.id],
      { reasonCode: 'decision' },
      encargado,
    );

    expect(resultado).toEqual({ cancelled: 1, alreadyCancelled: 1 });
    const turno = await ctx.prisma.shift.findUniqueOrThrow({ where: { id: futuro.id } });
    expect(turno.cancelledReason).toBe('No se completó el mínimo de participantes');
  });

  it('rechaza turnos de otro punto sin cancelar ninguno', async () => {
    const { location, futuro } = await escenario();
    const ajeno = await createLocation(ctx.prisma, { name: 'Otro punto' });
    const suyo = await createShift(ctx.prisma, ajeno.id, {
      startsAt: new Date('2026-08-29T15:00:00.000Z'),
    });

    await expect(
      service.cancel(location.id, [futuro.id, suyo.id], { reasonCode: 'decision' }, encargado),
    ).rejects.toThrow(/no es de este punto/);
    expect(await ctx.prisma.shift.count({ where: { status: ShiftStatus.CANCELLED } })).toBe(0);
  });

  it('reactivar lo deja lleno o abierto según quién sigue en él', async () => {
    const { location, futuro, otro } = await escenario();
    await service.cancel(location.id, [futuro.id, otro.id], { reasonCode: 'decision' }, encargado);

    const resultado = await service.reactivate(location.id, [futuro.id, otro.id], encargado);

    expect(resultado).toEqual({ reactivated: 2, notCancelled: 0, cancelledAssignments: 0 });
    const lleno = await ctx.prisma.shift.findUniqueOrThrow({ where: { id: futuro.id } });
    const abierto = await ctx.prisma.shift.findUniqueOrThrow({ where: { id: otro.id } });
    expect(lleno.status).toBe(ShiftStatus.FULL);
    expect(lleno.cancelledAt).toBeNull();
    expect(lleno.cancelledReason).toBeNull();
    expect(abierto.status).toBe(ShiftStatus.OPEN);

    const log = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: AUDIT_ACTIONS.SHIFT_REACTIVATED, entityId: futuro.id },
    });
    expect(log.metadata).toMatchObject({ shiftId: futuro.id });
  });

  it('al reactivar, avisa de las bajas que siguen registradas', async () => {
    const { location, ana, futuro } = await escenario();
    // Como lo deja el bot del encargado: turno y personas canceladas.
    await ctx.prisma.shift.update({
      where: { id: futuro.id },
      data: { status: ShiftStatus.CANCELLED, cancelledReason: 'Sin personal suficiente' },
    });
    await ctx.prisma.assignment.updateMany({
      where: { shiftId: futuro.id, participantId: ana.id },
      data: { status: AssignmentStatus.CANCELLED },
    });

    const resultado = await service.reactivate(location.id, [futuro.id], encargado);

    expect(resultado.cancelledAssignments).toBe(1);
    const turno = await ctx.prisma.shift.findUniqueOrThrow({ where: { id: futuro.id } });
    expect(turno.status).toBe(ShiftStatus.OPEN);
  });

  it('reactivar un turno que no estaba cancelado no hace nada', async () => {
    const { location, futuro } = await escenario();

    const resultado = await service.reactivate(location.id, [futuro.id], encargado);

    expect(resultado).toEqual({ reactivated: 0, notCancelled: 1, cancelledAssignments: 0 });
    expect(
      await ctx.prisma.auditLog.count({ where: { action: AUDIT_ACTIONS.SHIFT_REACTIVATED } }),
    ).toBe(0);
  });
});
