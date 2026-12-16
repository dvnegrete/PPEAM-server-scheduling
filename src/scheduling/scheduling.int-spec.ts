import {
  ActorType,
  AssignmentOrigin,
  AssignmentStatus,
  CoverageOfferStatus,
  CoverageRequestStatus,
  MaritalStatus,
  ParticipantStatus,
  ShiftStatus,
} from '@prisma/client';
import { createLocation, createParticipant, createShift, TZ } from '../../test/helpers/fixtures';
import { createTestContext, resetDatabase, TestContext } from '../../test/helpers/test-context';
import { DOMAIN_EVENTS } from '../events/domain-events';
import { AssignmentsService } from './assignments.service';
import { CoverageService, CoverageUnavailableError } from './coverage.service';
import { ScheduleGeneratorService } from './schedule-generator.service';
import { ShiftsService } from './shifts.service';

/** Reloj fijo: martes 25 de agosto de 2026, 12:00 hora del centro de México. */
const NOW = new Date('2026-08-25T18:00:00.000Z');

describe('Motor de turnos (integración)', () => {
  let ctx: TestContext;
  let assignments: AssignmentsService;
  let coverage: CoverageService;
  let shifts: ShiftsService;
  let generator: ScheduleGeneratorService;

  beforeAll(async () => {
    ctx = await createTestContext();
    assignments = ctx.module.get(AssignmentsService);
    coverage = ctx.module.get(CoverageService);
    shifts = ctx.module.get(ShiftsService);
    generator = ctx.module.get(ScheduleGeneratorService);
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    ctx.time.setClock(() => NOW);
  });

  describe('generación del calendario', () => {
    it('crea los turnos de lunes a viernes de todas las semanas del mes', async () => {
      const location = await createLocation(ctx.prisma);
      await ctx.prisma.shiftTemplate.create({
        data: {
          locationId: location.id,
          weekday: 3, // miércoles
          startMinute: 7 * 60,
          endMinute: 9 * 60,
          capacity: 3,
          weekOfMonth: 0, // todas las semanas
        },
      });

      const result = await generator.generateMonth(location.id, 2026, 9);

      // Septiembre de 2026 tiene cinco miércoles: 2, 9, 16, 23 y 30.
      expect(result.shiftsCreated).toBe(5);
      const created = await ctx.prisma.shift.findMany({ orderBy: { startsAt: 'asc' } });
      expect(created.map((shift) => shift.date.toISOString().slice(0, 10))).toEqual([
        '2026-09-02',
        '2026-09-09',
        '2026-09-16',
        '2026-09-23',
        '2026-09-30',
      ]);
    });

    it('crea el turno del 5.º sábado solo en los meses que lo tienen', async () => {
      const location = await createLocation(ctx.prisma);
      await ctx.prisma.shiftTemplate.create({
        data: {
          locationId: location.id,
          weekday: 6,
          startMinute: 7 * 60,
          endMinute: 9 * 60,
          capacity: 3,
          weekOfMonth: 5,
          autoFillOnly: false,
        },
      });

      // Agosto de 2026 tiene cinco sábados (el 29); septiembre solo cuatro.
      const agosto = await generator.generateMonth(location.id, 2026, 8);
      const septiembre = await generator.generateMonth(location.id, 2026, 9);

      expect(agosto.shiftsCreated).toBe(1);
      expect(septiembre.shiftsCreated).toBe(0);

      const shift = await ctx.prisma.shift.findFirstOrThrow();
      expect(shift.date.toISOString().slice(0, 10)).toBe('2026-08-29');
      expect(shift.weekOfMonth).toBe(5);
    });

    it('sienta a los titulares fijos y marca el turno como lleno', async () => {
      const location = await createLocation(ctx.prisma);
      const template = await ctx.prisma.shiftTemplate.create({
        data: {
          locationId: location.id,
          weekday: 1,
          startMinute: 7 * 60,
          endMinute: 9 * 60,
          capacity: 2,
          weekOfMonth: 0,
        },
      });
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana');
      const beto = await createParticipant(ctx.prisma, location.id, 'Beto');
      await ctx.prisma.recurringAssignment.createMany({
        data: [
          { shiftTemplateId: template.id, participantId: ana.id },
          { shiftTemplateId: template.id, participantId: beto.id },
        ],
      });

      const result = await generator.generateMonth(location.id, 2026, 9);

      expect(result.assignmentsCreated).toBe(result.shiftsCreated * 2);
      const shift = await ctx.prisma.shift.findFirstOrThrow({ orderBy: { startsAt: 'asc' } });
      expect(shift.status).toBe(ShiftStatus.FULL);
    });

    it('no sienta a un titular que está pausado', async () => {
      // Si el generador no mirara el estado, pausar a alguien no serviría de
      // nada: cada mes nuevo lo volvería a sentar en su franja y habría que
      // cancelarlo a mano una y otra vez.
      const location = await createLocation(ctx.prisma);
      const template = await ctx.prisma.shiftTemplate.create({
        data: {
          locationId: location.id,
          weekday: 1,
          startMinute: 7 * 60,
          endMinute: 9 * 60,
          capacity: 2,
          weekOfMonth: 0,
        },
      });
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
      const beto = await createParticipant(ctx.prisma, location.id, 'Beto Ruiz');
      await ctx.prisma.recurringAssignment.createMany({
        data: [
          { shiftTemplateId: template.id, participantId: ana.id },
          { shiftTemplateId: template.id, participantId: beto.id },
        ],
      });
      await ctx.prisma.participant.update({
        where: { id: beto.id },
        data: { status: ParticipantStatus.PAUSED },
      });

      const result = await generator.generateMonth(location.id, 2026, 9);

      // Solo Ana se sienta: un titular por turno en lugar de dos.
      expect(result.assignmentsCreated).toBe(result.shiftsCreated);
      const asignaciones = await ctx.prisma.assignment.findMany({
        select: { participantId: true },
        distinct: ['participantId'],
      });
      expect(asignaciones.map((a) => a.participantId)).toEqual([ana.id]);

      // El turno queda incompleto a propósito, con el hueco visible.
      const shift = await ctx.prisma.shift.findFirstOrThrow({ orderBy: { startsAt: 'asc' } });
      expect(shift.status).toBe(ShiftStatus.OPEN);

      // Y su turno fijo se conserva: al reactivarlo recupera su lugar sin
      // tener que volver a capturarlo.
      expect(
        await ctx.prisma.recurringAssignment.count({
          where: { participantId: beto.id, active: true },
        }),
      ).toBe(1);
    });

    it('vuelve a sentar al titular cuando se reactiva', async () => {
      const location = await createLocation(ctx.prisma);
      const template = await ctx.prisma.shiftTemplate.create({
        data: {
          locationId: location.id,
          weekday: 1,
          startMinute: 7 * 60,
          endMinute: 9 * 60,
          capacity: 2,
          weekOfMonth: 0,
        },
      });
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
      await ctx.prisma.recurringAssignment.create({
        data: { shiftTemplateId: template.id, participantId: ana.id },
      });
      await ctx.prisma.participant.update({
        where: { id: ana.id },
        data: { status: ParticipantStatus.PAUSED },
      });

      expect((await generator.generateMonth(location.id, 2026, 9)).assignmentsCreated).toBe(0);

      await ctx.prisma.participant.update({
        where: { id: ana.id },
        data: { status: ParticipantStatus.ACTIVE },
      });

      // Octubre, para no chocar con los turnos de septiembre ya materializados.
      const result = await generator.generateMonth(location.id, 2026, 10);
      expect(result.assignmentsCreated).toBe(result.shiftsCreated);
    });

    it('no duplica turnos ni pisa cambios al volver a generar el mismo mes', async () => {
      const location = await createLocation(ctx.prisma);
      await ctx.prisma.shiftTemplate.create({
        data: {
          locationId: location.id,
          weekday: 1,
          startMinute: 7 * 60,
          endMinute: 9 * 60,
          capacity: 3,
          weekOfMonth: 0,
        },
      });

      const primera = await generator.generateMonth(location.id, 2026, 9);
      const segunda = await generator.generateMonth(location.id, 2026, 9);

      expect(segunda.shiftsCreated).toBe(0);
      expect(segunda.shiftsExisting).toBe(primera.shiftsCreated);
      expect(await ctx.prisma.shift.count()).toBe(primera.shiftsCreated);
    });

    describe('completar un mes ya generado', () => {
      /** Una plantilla de miércoles de 7 a 9, y septiembre ya materializado. */
      async function mesGenerado(capacity = 3) {
        const location = await createLocation(ctx.prisma);
        const template = await ctx.prisma.shiftTemplate.create({
          data: {
            locationId: location.id,
            weekday: 3,
            startMinute: 7 * 60,
            endMinute: 9 * 60,
            capacity,
            weekOfMonth: 0,
          },
        });
        // Se genera sin titulares: es el caso real, el calendario se publicó
        // antes de capturar quién atiende cada franja.
        await generator.generateMonth(location.id, 2026, 9);
        return { location, template };
      }

      it('sienta a los titulares que faltan en los turnos que ya existían', async () => {
        // Sin esto, capturar o importar turnos fijos no servía de nada para el
        // mes en curso: los titulares solo aparecían en los meses creados
        // después, y el tablero de hoy seguía vacío.
        const { location, template } = await mesGenerado();
        const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
        await ctx.prisma.recurringAssignment.create({
          data: { shiftTemplateId: template.id, participantId: ana.id },
        });

        const result = await generator.generateMonth(location.id, 2026, 9);

        expect(result.shiftsCreated).toBe(0);
        expect(result.shiftsFilled).toBe(result.shiftsExisting);
        expect(result.assignmentsCreated).toBe(result.shiftsExisting);
        const asignaciones = await ctx.prisma.assignment.findMany({
          where: { participantId: ana.id },
        });
        expect(asignaciones).toHaveLength(5); // los cinco miércoles de septiembre
        expect(asignaciones.every((a) => a.origin === AssignmentOrigin.FIXED)).toBe(true);
      });

      it('no duplica a quien ya está sentado', async () => {
        const { location, template } = await mesGenerado();
        const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
        await ctx.prisma.recurringAssignment.create({
          data: { shiftTemplateId: template.id, participantId: ana.id },
        });

        await generator.generateMonth(location.id, 2026, 9);
        const segunda = await generator.generateMonth(location.id, 2026, 9);

        expect(segunda.assignmentsCreated).toBe(0);
        expect(segunda.shiftsFilled).toBe(0);
        expect(await ctx.prisma.assignment.count({ where: { participantId: ana.id } })).toBe(5);
      });

      it('no resucita a quien había cancelado ese día', async () => {
        // Es la decisión que no se puede deshacer: si alguien se dio de baja de
        // un turno concreto, volver a sentarlo haría que el turno pareciera
        // cubierto cuando en realidad hay un hueco.
        const { location, template } = await mesGenerado();
        const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
        await ctx.prisma.recurringAssignment.create({
          data: { shiftTemplateId: template.id, participantId: ana.id },
        });
        await generator.generateMonth(location.id, 2026, 9);

        const primero = await ctx.prisma.shift.findFirstOrThrow({
          where: { locationId: location.id },
          orderBy: { startsAt: 'asc' },
        });
        const suAsignacion = await ctx.prisma.assignment.findFirstOrThrow({
          where: { shiftId: primero.id, participantId: ana.id },
        });
        await assignments.cancel({ assignmentId: suAsignacion.id });

        await generator.generateMonth(location.id, 2026, 9);

        const enEseTurno = await ctx.prisma.assignment.findMany({
          where: { shiftId: primero.id, participantId: ana.id },
        });
        expect(enEseTurno).toHaveLength(1);
        expect(enEseTurno[0].status).toBe(AssignmentStatus.CANCELLED);
      });

      it('no avisa a nadie de que quedó sentado', async () => {
        // Es la consecuencia que más conviene advertir antes de regenerar: la
        // gente se enterará por el recordatorio del turno, que puede llegar con
        // poca antelación si el turno es de los próximos días.
        const { location, template } = await mesGenerado();
        const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
        await ctx.prisma.recurringAssignment.create({
          data: { shiftTemplateId: template.id, participantId: ana.id },
        });

        await generator.generateMonth(location.id, 2026, 9);

        expect(await ctx.prisma.assignment.count({ where: { participantId: ana.id } })).toBe(5);
        expect(await ctx.prisma.outboxMessage.count()).toBe(0);
        expect(await ctx.prisma.supervisorTask.count()).toBe(0);
      });

      describe('cambios de turnos fijos en un mes próximo ya generado', () => {
        // Septiembre es el mes siguiente al reloj de prueba (25 de agosto).

        /** Quita el turno fijo como lo haría el panel: la fila queda inactiva. */
        async function quitarTitular(participantId: string) {
          await ctx.prisma.recurringAssignment.updateMany({
            where: { participantId },
            data: { active: false },
          });
        }

        async function hacerTitular(templateId: string, participantId: string) {
          await ctx.prisma.recurringAssignment.create({
            data: { shiftTemplateId: templateId, participantId },
          });
        }

        async function primerTurno(locationId: string) {
          return ctx.prisma.shift.findFirstOrThrow({
            where: { locationId },
            orderBy: { startsAt: 'asc' },
          });
        }

        it('retira a quien ya no es titular y sienta al nuevo', async () => {
          const { location, template } = await mesGenerado(1);
          const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
          const beto = await createParticipant(ctx.prisma, location.id, 'Beto Ruiz');
          await hacerTitular(template.id, ana.id);
          await generator.generateMonth(location.id, 2026, 9);

          await quitarTitular(ana.id);
          await hacerTitular(template.id, beto.id);
          const result = await generator.generateMonth(location.id, 2026, 9, {
            id: 'admin-1',
            name: 'Elena Mora',
          });

          expect(result.formerHoldersReleased).toBe(5);
          expect(await ctx.prisma.assignment.count({ where: { participantId: ana.id } })).toBe(0);
          const deBeto = await ctx.prisma.assignment.findMany({
            where: { participantId: beto.id },
          });
          expect(deBeto).toHaveLength(5);
          expect(deBeto.every((a) => a.origin === AssignmentOrigin.FIXED)).toBe(true);
        });

        it('deja en la bitácora una entrada por cada fecha retirada', async () => {
          const { location, template } = await mesGenerado();
          const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
          await hacerTitular(template.id, ana.id);
          await generator.generateMonth(location.id, 2026, 9);

          await quitarTitular(ana.id);
          await generator.generateMonth(location.id, 2026, 9, {
            id: 'admin-1',
            name: 'Elena Mora',
          });

          const registros = await ctx.prisma.auditLog.findMany({
            where: { action: 'assignment.released' },
          });
          expect(registros).toHaveLength(5);
          const turnos = await ctx.prisma.shift.findMany({ where: { locationId: location.id } });
          expect(
            new Set(registros.map((r) => (r.metadata as { shiftId: string }).shiftId)),
          ).toEqual(new Set(turnos.map((t) => t.id)));
          expect(registros[0]).toMatchObject({
            actorType: ActorType.ADMIN,
            actorId: 'admin-1',
            actorName: 'Elena Mora',
          });
          expect(registros[0].metadata).toMatchObject({ participantName: 'Ana López' });
        });

        it('conserva la cancelación que el titular anterior ya había registrado', async () => {
          const { location, template } = await mesGenerado();
          const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
          await hacerTitular(template.id, ana.id);
          await generator.generateMonth(location.id, 2026, 9);
          const primero = await primerTurno(location.id);
          const suAsignacion = await ctx.prisma.assignment.findFirstOrThrow({
            where: { shiftId: primero.id, participantId: ana.id },
          });
          await assignments.cancel({
            assignmentId: suAsignacion.id,
            reason: 'Viaje',
            notify: false,
          });

          await quitarTitular(ana.id);
          const result = await generator.generateMonth(location.id, 2026, 9);

          expect(result.formerHoldersReleased).toBe(4);
          const restantes = await ctx.prisma.assignment.findMany({
            where: { participantId: ana.id },
          });
          expect(restantes).toHaveLength(1);
          expect(restantes[0]).toMatchObject({
            id: suAsignacion.id,
            status: AssignmentStatus.CANCELLED,
            cancelReason: 'Viaje',
          });
        });

        it('conserva a quien entró a cubrir y no sienta al nuevo si ya no cabe', async () => {
          const { location, template } = await mesGenerado(1);
          const carla = await createParticipant(ctx.prisma, location.id, 'Carla Díaz');
          const beto = await createParticipant(ctx.prisma, location.id, 'Beto Ruiz');
          const primero = await primerTurno(location.id);
          await assignments.assignManually({ shiftId: primero.id, participantId: carla.id });

          await hacerTitular(template.id, beto.id);
          const result = await generator.generateMonth(location.id, 2026, 9);

          expect(result.formerHoldersReleased).toBe(0);
          expect(result.holdersNotSeated).toBe(1);
          const enElPrimero = await ctx.prisma.assignment.findMany({
            where: { shiftId: primero.id },
          });
          expect(enElPrimero.map((a) => a.participantId)).toEqual([carla.id]);
          expect(await ctx.prisma.assignment.count({ where: { participantId: beto.id } })).toBe(4);
        });

        it('no retira a quien está en pausa y sigue siendo titular', async () => {
          const { location, template } = await mesGenerado();
          const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
          await hacerTitular(template.id, ana.id);
          await generator.generateMonth(location.id, 2026, 9);

          await ctx.prisma.participant.update({
            where: { id: ana.id },
            data: { status: ParticipantStatus.PAUSED },
          });
          const result = await generator.generateMonth(location.id, 2026, 9);

          expect(result.formerHoldersReleased).toBe(0);
          expect(
            await ctx.prisma.assignment.count({
              where: { participantId: ana.id, status: AssignmentStatus.ASSIGNED },
            }),
          ).toBe(5);
        });

        it('reabre el turno que queda con un lugar libre', async () => {
          const { location, template } = await mesGenerado(1);
          const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
          await hacerTitular(template.id, ana.id);
          await generator.generateMonth(location.id, 2026, 9);
          expect((await primerTurno(location.id)).status).toBe(ShiftStatus.FULL);

          await quitarTitular(ana.id);
          await generator.generateMonth(location.id, 2026, 9);

          const estados = await ctx.prisma.shift.findMany({
            where: { locationId: location.id },
            select: { status: true },
            distinct: ['status'],
          });
          expect(estados.map((turno) => turno.status)).toEqual([ShiftStatus.OPEN]);
        });

        it('en el mes en curso solo añade: quien dejó de ser titular sigue sentado', async () => {
          // El mes en curso ya se compartió y se está atendiendo; ahí los
          // cambios se hacen fecha por fecha desde el Tablero.
          const location = await createLocation(ctx.prisma);
          const template = await ctx.prisma.shiftTemplate.create({
            data: {
              locationId: location.id,
              weekday: 3,
              startMinute: 7 * 60,
              endMinute: 9 * 60,
              capacity: 3,
              weekOfMonth: 0,
            },
          });
          const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
          await hacerTitular(template.id, ana.id);
          await generator.generateMonth(location.id, 2026, 8);
          const antes = await ctx.prisma.assignment.count({
            where: { participantId: ana.id, status: AssignmentStatus.ASSIGNED },
          });

          await quitarTitular(ana.id);
          const result = await generator.generateMonth(location.id, 2026, 8);

          expect(result.formerHoldersReleased).toBe(0);
          expect(
            await ctx.prisma.assignment.count({
              where: { participantId: ana.id, status: AssignmentStatus.ASSIGNED },
            }),
          ).toBe(antes);
        });
      });

      it('un cambio de cupo en la franja no llega a los turnos ya creados', async () => {
        const { location, template } = await mesGenerado(2);

        await ctx.prisma.shiftTemplate.update({
          where: { id: template.id },
          data: { capacity: 4 },
        });
        await generator.generateMonth(location.id, 2026, 9);

        const cupos = await ctx.prisma.shift.findMany({
          select: { capacity: true },
          distinct: ['capacity'],
        });
        expect(cupos.map((turno) => turno.capacity)).toEqual([2]);
      });

      it('una franja agregada a mitad de mes crea turnos, incluso en días pasados', async () => {
        // El reloj está a mitad de septiembre, así que los miércoles 2 y 9 ya
        // pasaron. Conviene advertirlo: esos turnos nacen vacíos y ya no hay
        // forma de cubrirlos.
        const { location } = await mesGenerado();
        ctx.time.setClock(() => new Date('2026-09-16T18:00:00.000Z'));

        await ctx.prisma.shiftTemplate.create({
          data: {
            locationId: location.id,
            weekday: 3,
            startMinute: 15 * 60,
            endMinute: 17 * 60,
            capacity: 3,
            weekOfMonth: 0,
          },
        });

        const result = await generator.generateMonth(location.id, 2026, 9);

        expect(result.shiftsCreated).toBe(5);
        const enElPasado = await ctx.prisma.shift.count({
          where: { startMinute: 15 * 60, startsAt: { lt: new Date('2026-09-16T18:00:00.000Z') } },
        });
        expect(enElPasado).toBe(2);
      });

      it('respeta el cupo al completar', async () => {
        const { location, template } = await mesGenerado(2);
        const gente = [];
        for (const nombre of ['Ana López', 'Beto Ruiz', 'Carla Díaz']) {
          const persona = await createParticipant(ctx.prisma, location.id, nombre);
          gente.push(persona);
          await ctx.prisma.recurringAssignment.create({
            data: { shiftTemplateId: template.id, participantId: persona.id },
          });
        }

        await generator.generateMonth(location.id, 2026, 9);

        const primero = await ctx.prisma.shift.findFirstOrThrow({
          where: { locationId: location.id },
          orderBy: { startsAt: 'asc' },
        });
        expect(
          await ctx.prisma.assignment.count({
            where: { shiftId: primero.id, status: AssignmentStatus.ASSIGNED },
          }),
        ).toBe(2);
        expect(
          (await ctx.prisma.shift.findUniqueOrThrow({ where: { id: primero.id } })).status,
        ).toBe(ShiftStatus.FULL);
      });

      it('no toca los turnos que ya pasaron', async () => {
        // Sentar a alguien en un turno que ya ocurrió falsearía el historial.
        const { location, template } = await mesGenerado();
        const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
        await ctx.prisma.recurringAssignment.create({
          data: { shiftTemplateId: template.id, participantId: ana.id },
        });

        // El reloj avanza a octubre: septiembre entero queda en el pasado.
        ctx.time.setClock(() => new Date('2026-10-15T18:00:00.000Z'));
        const result = await generator.generateMonth(location.id, 2026, 9);

        expect(result.assignmentsCreated).toBe(0);
        expect(await ctx.prisma.assignment.count({ where: { participantId: ana.id } })).toBe(0);
      });

      it('no repuebla un turno cancelado', async () => {
        const { location, template } = await mesGenerado();
        const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
        await ctx.prisma.recurringAssignment.create({
          data: { shiftTemplateId: template.id, participantId: ana.id },
        });
        const primero = await ctx.prisma.shift.findFirstOrThrow({
          where: { locationId: location.id },
          orderBy: { startsAt: 'asc' },
        });
        await ctx.prisma.shift.update({
          where: { id: primero.id },
          data: { status: ShiftStatus.CANCELLED },
        });

        await generator.generateMonth(location.id, 2026, 9);

        expect(await ctx.prisma.assignment.count({ where: { shiftId: primero.id } })).toBe(0);
      });
    });

    it('respeta el cupo cuando hay más titulares fijos que lugares', async () => {
      const location = await createLocation(ctx.prisma);
      const template = await ctx.prisma.shiftTemplate.create({
        data: {
          locationId: location.id,
          weekday: 1,
          startMinute: 7 * 60,
          endMinute: 9 * 60,
          capacity: 2,
          weekOfMonth: 0,
        },
      });
      for (const nombre of ['Ana', 'Beto', 'Carla']) {
        const participant = await createParticipant(ctx.prisma, location.id, nombre);
        await ctx.prisma.recurringAssignment.create({
          data: { shiftTemplateId: template.id, participantId: participant.id },
        });
      }

      const result = await generator.generateMonth(location.id, 2026, 9);

      expect(result.overbookedTemplates).toContain(template.id);
      const shift = await ctx.prisma.shift.findFirstOrThrow({ orderBy: { startsAt: 'asc' } });
      expect(await shifts.countOccupied(shift.id)).toBe(2);
    });
  });

  describe('cancelación', () => {
    it('libera el lugar de inmediato y abre la vacante, sin esperar a nadie', async () => {
      const location = await createLocation(ctx.prisma);
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana');
      const beto = await createParticipant(ctx.prisma, location.id, 'Beto');
      const carla = await createParticipant(ctx.prisma, location.id, 'Carla');
      const shift = await createShift(ctx.prisma, location.id, {
        startsAt: new Date('2026-08-30T13:00:00.000Z'),
        participantIds: [ana.id, beto.id, carla.id],
      });
      const assignment = await ctx.prisma.assignment.findFirstOrThrow({
        where: { shiftId: shift.id, participantId: ana.id },
      });

      await assignments.cancel({ assignmentId: assignment.id });

      const updated = await ctx.prisma.assignment.findUniqueOrThrow({
        where: { id: assignment.id },
      });
      expect(updated.status).toBe(AssignmentStatus.CANCELLED);
      expect(updated.cancelledAt).not.toBeNull();

      const request = await ctx.prisma.coverageRequest.findFirstOrThrow({
        where: { shiftId: shift.id },
      });
      expect(request.status).toBe(CoverageRequestStatus.OPEN);
      expect(request.slotsNeeded).toBe(1);
      expect((await ctx.prisma.shift.findUniqueOrThrow({ where: { id: shift.id } })).status).toBe(
        ShiftStatus.OPEN,
      );
    });

    it('marca la vacante como urgente cuando el turno es inminente', async () => {
      const location = await createLocation(ctx.prisma, { settings: { urgentWindowHours: 24 } });
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana');
      const beto = await createParticipant(ctx.prisma, location.id, 'Beto');
      // Faltan seis horas para el turno.
      const shift = await createShift(ctx.prisma, location.id, {
        startsAt: new Date('2026-08-26T00:00:00.000Z'),
        participantIds: [ana.id, beto.id],
      });
      const assignment = await ctx.prisma.assignment.findFirstOrThrow({
        where: { shiftId: shift.id, participantId: ana.id },
      });

      await assignments.cancel({ assignmentId: assignment.id });

      const request = await ctx.prisma.coverageRequest.findFirstOrThrow();
      expect(request.urgent).toBe(true);
    });

    it('avisa cuando el turno queda con un solo participante', async () => {
      const location = await createLocation(ctx.prisma, { minCapacity: 2 });
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
      const beto = await createParticipant(ctx.prisma, location.id, 'Beto Ruiz');
      const shift = await createShift(ctx.prisma, location.id, {
        startsAt: new Date('2026-08-30T13:00:00.000Z'),
        participantIds: [ana.id, beto.id],
      });
      const assignment = await ctx.prisma.assignment.findFirstOrThrow({
        where: { shiftId: shift.id, participantId: ana.id },
      });

      const lowStaff = jest.fn<void, [Record<string, unknown>]>();
      ctx.events.on(DOMAIN_EVENTS.SHIFT_LOW_STAFF, lowStaff);

      await assignments.cancel({ assignmentId: assignment.id });

      expect(lowStaff).toHaveBeenCalledTimes(1);
      expect(lowStaff.mock.calls[0][0]).toMatchObject({
        remaining: 1,
        minCapacity: 2,
        remainingParticipantNames: ['Beto Ruiz'],
      });
      ctx.events.off(DOMAIN_EVENTS.SHIFT_LOW_STAFF, lowStaff);
    });

    it('cancela sin convocar cuando lo pide el administrador', async () => {
      // Una baja administrativa no es lo mismo que quince cancelaciones de
      // última hora: si cada turno abriera su convocatoria, el grupo recibiría
      // una ráfaga de avisos. El hueco queda visible en el tablero y el
      // administrador decide cuándo convocar.
      const location = await createLocation(ctx.prisma, { minCapacity: 2 });
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
      const beto = await createParticipant(ctx.prisma, location.id, 'Beto Ruiz');
      const shift = await createShift(ctx.prisma, location.id, {
        startsAt: new Date('2026-08-30T13:00:00.000Z'),
        participantIds: [ana.id, beto.id],
      });
      const assignment = await ctx.prisma.assignment.findFirstOrThrow({
        where: { shiftId: shift.id, participantId: ana.id },
      });

      await assignments.cancel({
        assignmentId: assignment.id,
        actorId: 'admin-1',
        actorName: 'Elena Mora',
        actorType: ActorType.ADMIN,
        reasonCode: 'baja',
        notify: false,
      });

      // El lugar sí se libera y el turno se recalcula: eso no es negociable.
      const updated = await ctx.prisma.assignment.findUniqueOrThrow({
        where: { id: assignment.id },
      });
      expect(updated.status).toBe(AssignmentStatus.CANCELLED);
      expect(updated.cancelledByName).toBe('Elena Mora');
      expect((await ctx.prisma.shift.findUniqueOrThrow({ where: { id: shift.id } })).status).toBe(
        ShiftStatus.OPEN,
      );

      // Pero no se convoca a nadie ni se molesta al encargado.
      expect(await ctx.prisma.coverageRequest.count()).toBe(0);
      expect(await ctx.prisma.supervisorTask.count()).toBe(0);
      expect(await ctx.prisma.outboxMessage.count()).toBe(0);
    });

    it('deja rastro en bitácora aunque no se convoque', async () => {
      // El rastro va dentro de la transacción: silenciar la convocatoria no
      // puede silenciar el registro de quién quitó a quién.
      const location = await createLocation(ctx.prisma);
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
      const shift = await createShift(ctx.prisma, location.id, {
        startsAt: new Date('2026-08-30T13:00:00.000Z'),
        participantIds: [ana.id],
      });
      const assignment = await ctx.prisma.assignment.findFirstOrThrow({
        where: { shiftId: shift.id },
      });

      await assignments.cancel({
        assignmentId: assignment.id,
        actorId: 'admin-1',
        actorName: 'Elena Mora',
        actorType: ActorType.ADMIN,
        notify: false,
      });

      const registro = await ctx.prisma.auditLog.findFirstOrThrow({
        where: { action: 'assignment.cancelled' },
      });
      expect(registro.actorName).toBe('Elena Mora');
      expect(registro.entityId).toBe(assignment.id);
    });

    it('por omisión sigue convocando', async () => {
      // La bandera es la excepción, no la norma: quien cancela por su cuenta
      // desde WhatsApp tiene que seguir dejando una vacante publicada.
      const location = await createLocation(ctx.prisma);
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
      const beto = await createParticipant(ctx.prisma, location.id, 'Beto Ruiz');
      const shift = await createShift(ctx.prisma, location.id, {
        startsAt: new Date('2026-08-30T13:00:00.000Z'),
        participantIds: [ana.id, beto.id],
      });
      const assignment = await ctx.prisma.assignment.findFirstOrThrow({
        where: { shiftId: shift.id, participantId: ana.id },
      });

      await assignments.cancel({ assignmentId: assignment.id });

      expect(await ctx.prisma.coverageRequest.count()).toBe(1);
    });

    describe('en pareja', () => {
      /** Ana y Beto, casados, los dos en el mismo turno; Carla también atiende. */
      async function matrimonioEnElMismoTurno() {
        const location = await createLocation(ctx.prisma, { minCapacity: 2 });
        const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
        const beto = await createParticipant(ctx.prisma, location.id, 'Beto Ruiz');
        const carla = await createParticipant(ctx.prisma, location.id, 'Carla Díaz');
        await ctx.prisma.participant.update({
          where: { id: ana.id },
          data: { maritalStatus: MaritalStatus.CASADO, spouseId: beto.id },
        });
        await ctx.prisma.participant.update({
          where: { id: beto.id },
          data: { maritalStatus: MaritalStatus.CASADO, spouseId: ana.id },
        });
        const shift = await createShift(ctx.prisma, location.id, {
          startsAt: new Date('2026-08-30T13:00:00.000Z'),
          participantIds: [ana.id, beto.id, carla.id],
        });
        const deAna = await ctx.prisma.assignment.findFirstOrThrow({
          where: { shiftId: shift.id, participantId: ana.id },
        });
        return { location, shift, ana, beto, carla, deAna };
      }

      const admin = {
        actorId: 'admin-1',
        actorType: ActorType.ADMIN,
        actorName: 'Elena Mora',
        reasonCode: 'visita_circuito',
        reason: 'salen de la ciudad',
      };

      it('cancela a los dos con el mismo motivo', async () => {
        const { shift, ana, beto, deAna } = await matrimonioEnElMismoTurno();

        const resultado = await assignments.cancelWithSpouse({
          assignmentId: deAna.id,
          ...admin,
        });

        expect(resultado.spouseCancelled).toBe('Beto Ruiz');
        const bajas = await ctx.prisma.assignment.findMany({
          where: { shiftId: shift.id, status: AssignmentStatus.CANCELLED },
        });
        expect(bajas).toHaveLength(2);
        expect(bajas.map((b) => b.participantId).sort()).toEqual([ana.id, beto.id].sort());
        // El motivo no se vuelve a preguntar: se copia tal cual.
        expect(bajas.every((b) => b.cancelReasonCode === 'visita_circuito')).toBe(true);
        expect(bajas.every((b) => b.cancelReason === 'salen de la ciudad')).toBe(true);
        expect(bajas.every((b) => b.cancelledByName === 'Elena Mora')).toBe(true);
      });

      it('deja una sola vacante, pidiendo dos lugares', async () => {
        // Dos bajas en el mismo turno no son dos convocatorias: es una sola
        // vacante que ahora necesita dos personas.
        const { shift, deAna } = await matrimonioEnElMismoTurno();

        await assignments.cancelWithSpouse({ assignmentId: deAna.id, ...admin });

        const vacantes = await ctx.prisma.coverageRequest.findMany({
          where: { shiftId: shift.id },
        });
        expect(vacantes).toHaveLength(1);
        expect(vacantes[0].slotsNeeded).toBe(2);
      });

      it('no toca al cónyuge si atiende otro turno', async () => {
        const { location, ana, beto, deAna } = await matrimonioEnElMismoTurno();
        // Beto sale de este turno y se sienta en otro.
        await ctx.prisma.assignment.deleteMany({ where: { participantId: beto.id } });
        const otro = await createShift(ctx.prisma, location.id, {
          startsAt: new Date('2026-08-31T13:00:00.000Z'),
          participantIds: [beto.id],
        });

        const resultado = await assignments.cancelWithSpouse({
          assignmentId: deAna.id,
          ...admin,
        });

        expect(resultado.spouseCancelled).toBeNull();
        const suyo = await ctx.prisma.assignment.findFirstOrThrow({
          where: { shiftId: otro.id, participantId: beto.id },
        });
        expect(suyo.status).toBe(AssignmentStatus.ASSIGNED);
        expect(ana).toBeDefined();
      });

      it('no hace nada si el cónyuge ya había cancelado ese día', async () => {
        const { shift, beto, deAna } = await matrimonioEnElMismoTurno();
        const deBeto = await ctx.prisma.assignment.findFirstOrThrow({
          where: { shiftId: shift.id, participantId: beto.id },
        });
        await assignments.cancel({ assignmentId: deBeto.id, reasonCode: 'otro' });

        const resultado = await assignments.cancelWithSpouse({
          assignmentId: deAna.id,
          ...admin,
        });

        // No se vuelve a cancelar ni se cambia el motivo que ya tenía.
        expect(resultado.spouseCancelled).toBeNull();
        const suyo = await ctx.prisma.assignment.findUniqueOrThrow({ where: { id: deBeto.id } });
        expect(suyo.cancelReasonCode).toBe('otro');
      });

      it('no hace nada si la persona no está casada', async () => {
        const { shift, carla } = await matrimonioEnElMismoTurno();
        const deCarla = await ctx.prisma.assignment.findFirstOrThrow({
          where: { shiftId: shift.id, participantId: carla.id },
        });

        const resultado = await assignments.cancelWithSpouse({
          assignmentId: deCarla.id,
          ...admin,
        });

        expect(resultado.spouseCancelled).toBeNull();
        expect(
          await ctx.prisma.assignment.count({
            where: { shiftId: shift.id, status: AssignmentStatus.CANCELLED },
          }),
        ).toBe(1);
      });

      it('no hace nada si su cónyuge no participa en los exhibidores', async () => {
        // Casada con alguien de fuera: solo está anotado su nombre, no hay
        // ningún turno que cancelar.
        const location = await createLocation(ctx.prisma, { minCapacity: 2 });
        const ana = await createParticipant(ctx.prisma, location.id, 'Ana López');
        const beto = await createParticipant(ctx.prisma, location.id, 'Beto Ruiz');
        await ctx.prisma.participant.update({
          where: { id: ana.id },
          data: { maritalStatus: MaritalStatus.CASADO, spouseName: 'Luis Ramírez' },
        });
        const shift = await createShift(ctx.prisma, location.id, {
          startsAt: new Date('2026-08-30T13:00:00.000Z'),
          participantIds: [ana.id, beto.id],
        });
        const deAna = await ctx.prisma.assignment.findFirstOrThrow({
          where: { shiftId: shift.id, participantId: ana.id },
        });

        const resultado = await assignments.cancelWithSpouse({
          assignmentId: deAna.id,
          ...admin,
        });

        expect(resultado.spouseCancelled).toBeNull();
        const beto2 = await ctx.prisma.assignment.findFirstOrThrow({
          where: { shiftId: shift.id, participantId: beto.id },
        });
        expect(beto2.status).toBe(AssignmentStatus.ASSIGNED);
      });
    });

    it('rechaza cancelar dos veces el mismo turno', async () => {
      const location = await createLocation(ctx.prisma);
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana');
      const shift = await createShift(ctx.prisma, location.id, {
        startsAt: new Date('2026-08-30T13:00:00.000Z'),
        participantIds: [ana.id],
      });
      const assignment = await ctx.prisma.assignment.findFirstOrThrow({
        where: { shiftId: shift.id },
      });

      await assignments.cancel({ assignmentId: assignment.id });
      await expect(assignments.cancel({ assignmentId: assignment.id })).rejects.toThrow(
        /ya estaba cancelado/,
      );
    });

    it('rechaza que el participante cancele un turno que ya pasó', async () => {
      const location = await createLocation(ctx.prisma);
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana');
      const shift = await createShift(ctx.prisma, location.id, {
        startsAt: new Date('2026-08-20T13:00:00.000Z'),
        participantIds: [ana.id],
      });
      const assignment = await ctx.prisma.assignment.findFirstOrThrow({
        where: { shiftId: shift.id },
      });

      await expect(assignments.cancel({ assignmentId: assignment.id })).rejects.toThrow(/ya pasó/);
    });

    it('en un turno pasado, el administrador la registra solo para el histórico', async () => {
      const location = await createLocation(ctx.prisma, { minCapacity: 2 });
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana');
      const beto = await createParticipant(ctx.prisma, location.id, 'Beto');
      const shift = await createShift(ctx.prisma, location.id, {
        startsAt: new Date('2026-08-20T13:00:00.000Z'),
        participantIds: [ana.id, beto.id],
      });
      const assignment = await ctx.prisma.assignment.findFirstOrThrow({
        where: { shiftId: shift.id, participantId: ana.id },
      });

      const cancelled = jest.fn();
      const lowStaff = jest.fn();
      ctx.events.on(DOMAIN_EVENTS.ASSIGNMENT_CANCELLED, cancelled);
      ctx.events.on(DOMAIN_EVENTS.SHIFT_LOW_STAFF, lowStaff);

      await assignments.cancel({
        assignmentId: assignment.id,
        actorId: 'admin-1',
        actorType: ActorType.ADMIN,
        actorName: 'Elena Mora',
        reasonCode: 'enfermedad',
        reason: 'Se supo después',
      });

      ctx.events.off(DOMAIN_EVENTS.ASSIGNMENT_CANCELLED, cancelled);
      ctx.events.off(DOMAIN_EVENTS.SHIFT_LOW_STAFF, lowStaff);

      const updated = await ctx.prisma.assignment.findUniqueOrThrow({
        where: { id: assignment.id },
      });
      expect(updated.status).toBe(AssignmentStatus.CANCELLED);
      expect(updated.cancelReasonCode).toBe('enfermedad');
      expect(updated.cancelledAt!.getTime()).toBeGreaterThan(shift.startsAt.getTime());

      // Sin convocatoria ni avisos: ese lugar ya no se puede ocupar.
      expect(cancelled).not.toHaveBeenCalled();
      expect(lowStaff).not.toHaveBeenCalled();
      expect(await ctx.prisma.coverageRequest.count()).toBe(0);

      const log = await ctx.prisma.auditLog.findFirstOrThrow({
        where: { action: 'assignment.cancelled' },
      });
      expect(log.after).toMatchObject({ late: true });
    });

    it('sigue rechazando la baja en un turno cancelado por completo, aunque ya pasó', async () => {
      const location = await createLocation(ctx.prisma);
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana');
      const shift = await createShift(ctx.prisma, location.id, {
        startsAt: new Date('2026-08-20T13:00:00.000Z'),
        participantIds: [ana.id],
      });
      await ctx.prisma.shift.update({
        where: { id: shift.id },
        data: { status: ShiftStatus.CANCELLED },
      });
      const assignment = await ctx.prisma.assignment.findFirstOrThrow({
        where: { shiftId: shift.id },
      });

      await expect(
        assignments.cancel({
          assignmentId: assignment.id,
          actorId: 'admin-1',
          actorType: ActorType.ADMIN,
        }),
      ).rejects.toThrow(/cancelado por completo/);
    });
  });

  describe('coberturas', () => {
    async function escenarioConVacante() {
      const location = await createLocation(ctx.prisma);
      const ana = await createParticipant(ctx.prisma, location.id, 'Ana');
      const beto = await createParticipant(ctx.prisma, location.id, 'Beto');
      const carla = await createParticipant(ctx.prisma, location.id, 'Carla');
      const dora = await createParticipant(ctx.prisma, location.id, 'Dora');
      const encargado = await createParticipant(ctx.prisma, location.id, 'Elena');
      const shift = await createShift(ctx.prisma, location.id, {
        startsAt: new Date('2026-08-30T13:00:00.000Z'),
        capacity: 3,
        participantIds: [ana.id, beto.id, carla.id],
      });
      const assignment = await ctx.prisma.assignment.findFirstOrThrow({
        where: { shiftId: shift.id, participantId: ana.id },
      });
      await assignments.cancel({ assignmentId: assignment.id });
      const request = await ctx.prisma.coverageRequest.findFirstOrThrow();
      return { location, shift, request, ana, beto, carla, dora, encargado };
    }

    it('registra el ofrecimiento sin asignar el lugar todavía', async () => {
      const { request, dora, shift } = await escenarioConVacante();

      await coverage.offer(request.id, dora.id);

      const offer = await ctx.prisma.coverageOffer.findFirstOrThrow();
      expect(offer.status).toBe(CoverageOfferStatus.PENDING);
      // Hasta que un encargado apruebe, el lugar sigue libre.
      expect(await shifts.countOccupied(shift.id)).toBe(2);
    });

    it('impide ofrecerse a un turno en el que ya se tiene lugar', async () => {
      const { request, beto } = await escenarioConVacante();
      await expect(coverage.offer(request.id, beto.id)).rejects.toThrow(/Ya tienes lugar/);
    });

    it('asigna el lugar al aprobar y agradece a quien no fue elegido', async () => {
      const { request, dora, ana, encargado, shift } = await escenarioConVacante();

      await coverage.offer(request.id, dora.id);
      const segundoOfrecimiento = await coverage.offer(request.id, ana.id);
      const primerOfrecimiento = await ctx.prisma.coverageOffer.findFirstOrThrow({
        where: { participantId: dora.id },
      });

      const fulfilled = jest.fn<void, [{ notSelectedParticipantIds: string[] }]>();
      ctx.events.on(DOMAIN_EVENTS.COVERAGE_FULFILLED, fulfilled);

      await coverage.approve(primerOfrecimiento.id, encargado.id);

      expect(await shifts.countOccupied(shift.id)).toBe(3);
      const aprobado = await ctx.prisma.coverageOffer.findUniqueOrThrow({
        where: { id: primerOfrecimiento.id },
      });
      expect(aprobado.status).toBe(CoverageOfferStatus.APPROVED);
      expect(aprobado.decidedById).toBe(encargado.id);

      const noElegido = await ctx.prisma.coverageOffer.findUniqueOrThrow({
        where: { id: segundoOfrecimiento },
      });
      expect(noElegido.status).toBe(CoverageOfferStatus.DECLINED);

      expect(fulfilled).toHaveBeenCalledTimes(1);
      expect(fulfilled.mock.calls[0][0].notSelectedParticipantIds).toEqual([ana.id]);
      ctx.events.off(DOMAIN_EVENTS.COVERAGE_FULFILLED, fulfilled);

      const request2 = await ctx.prisma.coverageRequest.findUniqueOrThrow({
        where: { id: request.id },
      });
      expect(request2.status).toBe(CoverageRequestStatus.FULFILLED);
    });

    it('con dos aprobaciones simultáneas para un solo lugar, gana una y la otra falla', async () => {
      const { request, dora, ana, encargado, shift } = await escenarioConVacante();

      const ofertaDora = await coverage.offer(request.id, dora.id);
      const ofertaAna = await coverage.offer(request.id, ana.id);

      const resultados = await Promise.allSettled([
        coverage.approve(ofertaDora, encargado.id),
        coverage.approve(ofertaAna, encargado.id),
      ]);

      const exitosas = resultados.filter((r) => r.status === 'fulfilled');
      const fallidas = resultados.filter((r) => r.status === 'rejected');
      expect(exitosas).toHaveLength(1);
      expect(fallidas).toHaveLength(1);

      // Lo esencial: nunca se excede el cupo del turno.
      expect(await shifts.countOccupied(shift.id)).toBe(3);
    });

    it('una cobertura no puede ocupar el lugar extra', async () => {
      // El cuarto lugar es una decisión del administrador, no algo que se pueda
      // tomar desde WhatsApp: la aprobación de coberturas sigue midiendo contra
      // la meta del turno, aunque el punto admita una persona más.
      const { request, dora, ana, encargado, shift } = await escenarioConVacante();

      const ofertaDora = await coverage.offer(request.id, dora.id);
      const ofertaAna = await coverage.offer(request.id, ana.id);

      await coverage.approve(ofertaDora, encargado.id);
      expect(await shifts.countOccupied(shift.id)).toBe(3);

      // El turno ya alcanzó su meta: la segunda aprobación no entra, pese a que
      // el tope del punto son cuatro.
      await expect(coverage.approve(ofertaAna, encargado.id)).rejects.toThrow();
      expect(await shifts.countOccupied(shift.id)).toBe(3);
    });

    it('no acepta ofrecimientos después del plazo de cierre', async () => {
      const { request, dora } = await escenarioConVacante();
      await ctx.prisma.coverageRequest.update({
        where: { id: request.id },
        data: { closesAt: new Date('2026-08-25T17:00:00.000Z') },
      });

      await expect(coverage.offer(request.id, dora.id)).rejects.toThrow(CoverageUnavailableError);
    });

    it('cierra las vacantes vencidas y expira sus ofrecimientos', async () => {
      const { request, dora } = await escenarioConVacante();
      await coverage.offer(request.id, dora.id);
      await ctx.prisma.coverageRequest.update({
        where: { id: request.id },
        data: { closesAt: new Date('2026-08-25T17:00:00.000Z') },
      });

      const cerradas = await coverage.expireStale();

      expect(cerradas).toBe(1);
      const actualizada = await ctx.prisma.coverageRequest.findUniqueOrThrow({
        where: { id: request.id },
      });
      expect(actualizada.status).toBe(CoverageRequestStatus.EXPIRED);
      const offer = await ctx.prisma.coverageOffer.findFirstOrThrow();
      expect(offer.status).toBe(CoverageOfferStatus.EXPIRED);
    });

    it('reutiliza la vacante abierta cuando cancela una segunda persona', async () => {
      const { request, beto, shift } = await escenarioConVacante();
      const assignmentBeto = await ctx.prisma.assignment.findFirstOrThrow({
        where: { shiftId: shift.id, participantId: beto.id },
      });

      await assignments.cancel({ assignmentId: assignmentBeto.id });

      const requests = await ctx.prisma.coverageRequest.findMany({ where: { shiftId: shift.id } });
      expect(requests).toHaveLength(1);
      expect(requests[0].id).toBe(request.id);
      expect(requests[0].slotsNeeded).toBe(2);
    });

    it('deja registro en bitácora de la aprobación automática', async () => {
      const { request, dora } = await escenarioConVacante();
      const offerId = await coverage.offer(request.id, dora.id);

      await coverage.approve(offerId, null, { automatic: true });

      const log = await ctx.prisma.auditLog.findFirstOrThrow({
        where: { action: 'coverage.auto_approved' },
      });
      expect(log.actorType).toBe('SYSTEM');
      expect((log.metadata as { automatic: boolean }).automatic).toBe(true);
    });
  });

  it('formatea la etiqueta del turno en español', async () => {
    const location = await createLocation(ctx.prisma);
    const shift = await createShift(ctx.prisma, location.id, {
      startsAt: new Date('2026-08-27T13:00:00.000Z'),
      date: new Date(Date.UTC(2026, 7, 27)),
      startMinute: 7 * 60,
      endMinute: 9 * 60,
    });
    expect(shifts.label(shift, TZ)).toBe('jueves 27 de agosto, 7:00 a 9:00');
  });
});
