import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ActorType, AssignmentStatus, ShiftStatus } from '@prisma/client';
import { AUDIT_ACTIONS, AuditService } from '../audit/audit.service';
import { displayName, fullName } from '../common/names/person-name';
import { SettingsService } from '../common/settings/settings.service';
import { TimeService } from '../common/time/time.service';
import { DomainEventBus } from '../events/domain-event-bus';
import {
  AssignmentCancelledEvent,
  AssignmentConfirmedEvent,
  DOMAIN_EVENTS,
  ShiftLowStaffEvent,
} from '../events/domain-events';
import { PrismaService } from '../prisma/prisma.service';
import { CoverageService } from './coverage.service';
import { OCCUPYING_STATUSES, ShiftsService } from './shifts.service';

/** Motivos frecuentes, para poder agruparlos en los reportes. */
export const CANCEL_REASON_CODES = ['enfermedad', 'trabajo', 'viaje', 'otro'] as const;
export type CancelReasonCode = (typeof CANCEL_REASON_CODES)[number];

export interface CancelParams {
  assignmentId: string;
  /** Quién ejecuta la baja; null cuando la origina el propio participante. */
  actorId?: string | null;
  actorType?: ActorType;
  /** Nombre de quien la captura, para mostrarlo en el tablero sin más consultas. */
  actorName?: string | null;
  reason?: string;
  /**
   * Motivo de la lista corta. Se tipa como texto porque el panel puede agregar
   * motivos propios sin tocar el dominio; la validación vive en el DTO.
   */
  reasonCode?: string;
  /**
   * Si hay que convocar a alguien para el hueco. Por omisión sí.
   *
   * Con `false` se cancela en silencio: no se publica el evento —que avisa al
   * encargado—, no se abre la cobertura y no se emite la alerta de falta de
   * gente. Es lo que necesita una baja administrativa: dar de baja a quien tiene
   * quince turnos futuros abriría quince convocatorias y saturaría el grupo de
   * golpe, cuando lo que toca es que el administrador decida cuándo convocar.
   *
   * La bitácora y el recálculo del turno **no** se omiten nunca: van dentro de
   * la transacción y son el rastro del movimiento.
   */
  notify?: boolean;
}

/** Resultado de una cancelación en pareja. */
export interface CoupleCancelResult {
  /**
   * Nombre del cónyuge, si también se canceló; `null` si no había a quién.
   * No se devuelve el nombre de quien se canceló directamente: el panel ya lo
   * tiene, es lo que mostraba en el diálogo.
   */
  spouseCancelled: string | null;
}

@Injectable()
export class AssignmentsService {
  private readonly logger = new Logger(AssignmentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly time: TimeService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly shifts: ShiftsService,
    private readonly coverage: CoverageService,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * Da de baja a un participante de su turno.
   *
   * La baja se aplica de inmediato, sin esperar la aprobación de nadie: esa
   * espera es justamente el problema que el sistema viene a resolver. El
   * encargado se entera enseguida y puede revisarla, pero nunca la bloquea.
   *
   * En un turno que ya empezó, un administrador puede registrarla después —por
   * ejemplo, cuando alguien faltó y el motivo se supo más tarde—. Queda solo
   * para el histórico: sin evento, sin vacante y sin alerta. Se reconoce porque
   * `cancelledAt` es posterior al inicio del turno.
   */
  async cancel(params: CancelParams): Promise<void> {
    const assignment = await this.prisma.assignment.findUnique({
      where: { id: params.assignmentId },
      include: { shift: { include: { location: true } }, participant: true },
    });
    if (!assignment) throw new NotFoundException(`No existe la asignación ${params.assignmentId}`);

    if (assignment.status === AssignmentStatus.CANCELLED) {
      throw new BadRequestException('Ese turno ya estaba cancelado');
    }
    if (assignment.shift.status === ShiftStatus.CANCELLED) {
      throw new BadRequestException('Ese turno fue cancelado por completo');
    }
    // Un turno que ya empezó solo admite la baja como registro histórico, y
    // solo desde el panel: es quien se entera después de que alguien faltó y por
    // qué. El participante no puede cancelar algo que ya ocurrió.
    const late = assignment.shift.startsAt <= this.time.now();
    if (late && params.actorType !== ActorType.ADMIN) {
      throw new BadRequestException('Ese turno ya pasó');
    }

    const location = assignment.shift.location;
    const settings = this.settings.resolve(location);
    const shiftLabel = this.shifts.label(assignment.shift, location.timezone);

    const remaining = await this.prisma.$transaction(async (tx) => {
      await tx.assignment.update({
        where: { id: assignment.id },
        data: {
          status: AssignmentStatus.CANCELLED,
          cancelledAt: this.time.now(),
          cancelReason: params.reason ?? null,
          cancelReasonCode: params.reasonCode ?? null,
          // Quien captura la baja; si la origina el propio participante, es él mismo.
          cancelledByName: params.actorName ?? fullName(assignment.participant),
        },
      });

      await this.audit.record(
        {
          actorType: params.actorType ?? ActorType.PARTICIPANT,
          actorId: params.actorId ?? assignment.participantId,
          actorName: params.actorName ?? fullName(assignment.participant),
          action: AUDIT_ACTIONS.ASSIGNMENT_CANCELLED,
          entity: 'Assignment',
          entityId: assignment.id,
          before: { status: assignment.status },
          after: {
            status: AssignmentStatus.CANCELLED,
            reason: params.reason ?? null,
            reasonCode: params.reasonCode ?? null,
            ...(late && { late: true }),
          },
          metadata: {
            shiftId: assignment.shiftId,
            shiftLabel,
            participantName: fullName(assignment.participant),
          },
        },
        tx,
      );

      await this.shifts.recomputeStatus(assignment.shiftId, tx);

      return tx.assignment.count({
        where: { shiftId: assignment.shiftId, status: { in: OCCUPYING_STATUSES } },
      });
    });

    if (late) {
      // Histórico: el lugar ya no se puede ocupar, así que no hay a quién
      // convocar ni hueco que anunciar.
      this.logger.log(
        `${displayName(assignment.participant)} queda registrada su baja de ${shiftLabel}, ` +
          'ya pasado, solo para el histórico',
      );
      return;
    }

    if (params.notify === false) {
      this.logger.log(
        `${displayName(assignment.participant)} queda fuera de ${shiftLabel} sin convocatoria; ` +
          `quedan ${remaining} de ${assignment.shift.capacity}`,
      );
      return;
    }

    const urgent = this.time.isWithinHours(assignment.shift.startsAt, settings.urgentWindowHours);

    const cancelledEvent: AssignmentCancelledEvent = {
      locationId: location.id,
      shiftId: assignment.shiftId,
      assignmentId: assignment.id,
      participantId: assignment.participantId,
      participantName: fullName(assignment.participant),
      remaining,
      capacity: assignment.shift.capacity,
      minCapacity: location.minCapacity,
      urgent,
      shiftLabel,
      startsAt: assignment.shift.startsAt,
      reason: params.reason,
      bySelf: !params.actorId || params.actorId === assignment.participantId,
    };
    await this.events.publish(DOMAIN_EVENTS.ASSIGNMENT_CANCELLED, cancelledEvent);

    // Abrir la vacante es parte del mismo acto: quien cancela deja un hueco que
    // hay que publicar cuanto antes.
    await this.coverage.openForShift(assignment.shiftId, { urgent });

    if (remaining > 0 && remaining < location.minCapacity) {
      await this.emitLowStaff(assignment.shiftId, shiftLabel, remaining, location, urgent);
    }

    this.logger.log(
      `${displayName(assignment.participant)} canceló ${shiftLabel}; quedan ${remaining} de ${assignment.shift.capacity}` +
        (urgent ? ' (urgente)' : ''),
    );
  }

  /**
   * Cancela a alguien y, si se pide, también a su cónyuge **en ese mismo turno**.
   *
   * Los dos cónyuges atienden casi siempre la misma franja —por eso se capturó
   * el vínculo—, así que cancelar a uno y tener que acordarse del otro era pedir
   * que se olvidara. Cuando no van, no van los dos.
   *
   * El cónyuge se resuelve **aquí y no en el panel**. Si el panel mandara un
   * `assignmentId`, una petición preparada a mano podría dar de baja a
   * cualquiera: así solo se puede cancelar a quien de verdad es el cónyuge y de
   * verdad tiene lugar en ese turno.
   *
   * No es una operación atómica, y es a propósito: `cancel()` hace su propia
   * transacción, publica su evento y abre la vacante. Si la segunda falla, la
   * primera ya está hecha y el administrador ve el turno con una baja y puede
   * repetir; lo contrario —envolverlas y deshacer la primera— dejaría al grupo
   * con un aviso de cobertura ya emitido por una baja revertida.
   */
  async cancelWithSpouse(params: CancelParams): Promise<CoupleCancelResult> {
    const asignacion = await this.prisma.assignment.findUnique({
      where: { id: params.assignmentId },
      include: { participant: true },
    });
    if (!asignacion) {
      throw new NotFoundException(`No existe la asignación ${params.assignmentId}`);
    }

    // El cónyuge se busca antes de cancelar: después, la baja ya no cambia el
    // vínculo, pero leerlo antes deja claro sobre qué se decidió.
    const conyuge = await this.spouseInSameShift(asignacion.participant, asignacion.shiftId);

    await this.cancel(params);

    if (!conyuge) return { spouseCancelled: null };

    // El mismo motivo: una pareja que no puede ir suele no poder por lo mismo, y
    // volver a preguntarlo sería capturar dos veces el mismo dato.
    await this.cancel({ ...params, assignmentId: conyuge.assignmentId });

    return { spouseCancelled: conyuge.name };
  }

  /**
   * La asignación ocupante del cónyuge en ese turno, si la hay.
   *
   * Devuelve `null` cuando no está casado, cuando su cónyuge no es participante
   * —solo está anotado su nombre—, cuando atiende otro turno, o cuando ya
   * canceló ese día: en ninguno de esos casos hay nada que cancelar.
   */
  private async spouseInSameShift(
    participant: { spouseId: string | null },
    shiftId: string,
  ): Promise<{ assignmentId: string; name: string } | null> {
    if (!participant.spouseId) return null;

    const asignacion = await this.prisma.assignment.findFirst({
      where: {
        shiftId,
        participantId: participant.spouseId,
        status: { in: OCCUPYING_STATUSES },
      },
      include: { participant: true },
    });

    return asignacion
      ? { assignmentId: asignacion.id, name: displayName(asignacion.participant) }
      : null;
  }

  /**
   * Sienta a un participante en un turno por decisión de un administrador.
   *
   * Es el cierre del ciclo cuando la convocatoria se hace por fuera del sistema:
   * alguien responde la encuesta del grupo y el administrador lo registra aquí
   * para que el tablero vuelva a reflejar la realidad.
   *
   * El bloqueo de fila sobre el turno es el mismo que usa la aprobación de
   * coberturas: sin él, dos administradores registrando a la vez la respuesta de
   * dos personas distintas podrían dejar el turno con más gente que su cupo.
   */
  async assignManually(params: {
    shiftId: string;
    participantId: string;
    /** Nota de esa vez; se guarda en la asignación, no en la persona. */
    note?: string | null;
    actorId?: string | null;
    actorName?: string | null;
    actorType?: ActorType;
  }): Promise<void> {
    const outcome = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM shifts WHERE id = ${params.shiftId} FOR UPDATE`;

      const shift = await tx.shift.findUnique({
        where: { id: params.shiftId },
        include: { location: true },
      });
      if (!shift) throw new NotFoundException('Ese turno ya no existe');
      if (shift.status === ShiftStatus.CANCELLED) {
        throw new BadRequestException('Ese turno está cancelado');
      }

      const participant = await tx.participant.findUnique({
        where: { id: params.participantId },
      });
      if (!participant) throw new NotFoundException('Ese participante ya no existe');
      if (participant.status !== 'ACTIVE') {
        throw new BadRequestException(
          `${displayName(participant)} no está activo entre los participantes`,
        );
      }

      const occupied = await tx.assignment.count({
        where: { shiftId: shift.id, status: { in: OCCUPYING_STATUSES } },
      });

      // El tope de admisión no es el cupo. `capacity` es la **meta**: manda en el
      // color del turno, en el estado `FULL` y en a cuánta gente se convoca. El
      // administrador puede sentar a alguien por encima de esa meta —un turno
      // holgado no es un problema que haya que impedir— pero no más allá del tope
      // del punto. Por eso el extra solo entra por aquí: la aprobación de
      // coberturas por WhatsApp sigue midiendo contra `capacity`.
      const tope = Math.max(shift.capacity, shift.location.maxCapacity);
      if (occupied >= tope) {
        throw new BadRequestException(
          `Ese turno ya tiene ${occupied} persona(s), que es el máximo del punto`,
        );
      }

      const existing = await tx.assignment.findUnique({
        where: {
          shiftId_participantId: { shiftId: shift.id, participantId: participant.id },
        },
      });
      if (existing && OCCUPYING_STATUSES.includes(existing.status)) {
        throw new BadRequestException(`${displayName(participant)} ya tiene lugar en ese turno`);
      }

      // La fila se reutiliza si esta persona había cancelado antes: el índice único
      // lo exige. Por eso se limpian los datos de la baja y se sella la fecha nueva.
      await tx.assignment.upsert({
        where: {
          shiftId_participantId: { shiftId: shift.id, participantId: participant.id },
        },
        create: {
          shiftId: shift.id,
          participantId: participant.id,
          origin: 'COVERAGE',
          status: AssignmentStatus.ASSIGNED,
          assignedAt: this.time.now(),
          assignedByName: params.actorName ?? null,
          note: params.note?.trim() || null,
        },
        update: {
          origin: 'COVERAGE',
          status: AssignmentStatus.ASSIGNED,
          assignedAt: this.time.now(),
          assignedByName: params.actorName ?? null,
          // La nota es de esta vez, así que sustituye a la de la ocasión previa
          // cuando la fila se reutiliza.
          note: params.note?.trim() || null,
          cancelledAt: null,
          cancelReason: null,
          cancelReasonCode: null,
          cancelledByName: null,
          confirmedAt: null,
          remindedAt: null,
        },
      });

      // Si el turno quedó cubierto, la vacante abierta deja de tener sentido.
      const ocupadosAhora = occupied + 1;
      if (ocupadosAhora >= shift.capacity) {
        await tx.coverageRequest.updateMany({
          where: { shiftId: shift.id, status: 'OPEN' },
          data: { status: 'FULFILLED' },
        });
      }

      await this.shifts.recomputeStatus(shift.id, tx);

      const shiftLabel = this.shifts.label(shift, shift.location.timezone);
      await this.audit.record(
        {
          actorType: params.actorType ?? ActorType.ADMIN,
          actorId: params.actorId ?? null,
          actorName: params.actorName ?? null,
          action: AUDIT_ACTIONS.ASSIGNMENT_CREATED,
          entity: 'Assignment',
          entityId: `${shift.id}:${participant.id}`,
          after: { participantId: participant.id, origin: 'COVERAGE' },
          metadata: {
            shiftId: shift.id,
            shiftLabel,
            participantName: fullName(participant),
            manual: true,
          },
        },
        tx,
      );

      return { shiftLabel, participantName: displayName(participant) };
    });

    this.logger.log(
      `${outcome.participantName} queda asignado a ${outcome.shiftLabel}` +
        (params.actorName ? ` (registrado por ${params.actorName})` : ''),
    );
  }

  /** El participante confirma que sí asistirá (respuesta al recordatorio). */
  async confirm(assignmentId: string): Promise<void> {
    const assignment = await this.prisma.assignment.findUnique({
      where: { id: assignmentId },
      include: { shift: { include: { location: true } } },
    });
    if (!assignment) throw new NotFoundException(`No existe la asignación ${assignmentId}`);
    if (assignment.status === AssignmentStatus.CANCELLED) {
      throw new BadRequestException('Ese turno ya fue cancelado');
    }
    if (assignment.status === AssignmentStatus.CONFIRMED) return;

    await this.prisma.assignment.update({
      where: { id: assignmentId },
      data: { status: AssignmentStatus.CONFIRMED, confirmedAt: this.time.now() },
    });

    await this.audit.record({
      actorType: ActorType.PARTICIPANT,
      actorId: assignment.participantId,
      action: AUDIT_ACTIONS.ASSIGNMENT_CONFIRMED,
      entity: 'Assignment',
      entityId: assignmentId,
      metadata: { shiftId: assignment.shiftId },
    });

    const event: AssignmentConfirmedEvent = {
      locationId: assignment.shift.locationId,
      shiftId: assignment.shiftId,
      assignmentId,
      participantId: assignment.participantId,
      shiftLabel: this.shifts.label(assignment.shift, assignment.shift.location.timezone),
    };
    await this.events.publish(DOMAIN_EVENTS.ASSIGNMENT_CONFIRMED, event);
  }

  private async emitLowStaff(
    shiftId: string,
    shiftLabel: string,
    remaining: number,
    location: { id: string; minCapacity: number },
    urgent: boolean,
  ): Promise<void> {
    const survivors = await this.prisma.assignment.findMany({
      where: { shiftId, status: { in: OCCUPYING_STATUSES } },
      include: { participant: true },
    });

    const event: ShiftLowStaffEvent = {
      locationId: location.id,
      shiftId,
      shiftLabel,
      startsAt: (await this.shifts.findById(shiftId)).startsAt,
      remaining,
      minCapacity: location.minCapacity,
      urgent,
      remainingParticipantNames: survivors.map((item) => displayName(item.participant)),
    };
    await this.events.publish(DOMAIN_EVENTS.SHIFT_LOW_STAFF, event);
  }
}
