import { Injectable, Logger } from '@nestjs/common';
import { ActorType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** Acciones registradas. Son la base de los reportes, así que no se renombran a la ligera. */
export const AUDIT_ACTIONS = {
  SHIFT_GENERATED: 'shift.generated',
  SHIFT_CANCELLED: 'shift.cancelled',
  /** Se deshizo la cancelación de un turno completo desde el panel. */
  SHIFT_REACTIVATED: 'shift.reactivated',
  SHIFT_KEPT: 'shift.kept',
  ASSIGNMENT_CREATED: 'assignment.created',
  ASSIGNMENT_CONFIRMED: 'assignment.confirmed',
  ASSIGNMENT_CANCELLED: 'assignment.cancelled',
  /** Se quitó a alguien de una fecha porque ya no es titular de ese turno fijo. */
  ASSIGNMENT_RELEASED: 'assignment.released',
  COVERAGE_OPENED: 'coverage.opened',
  COVERAGE_BROADCAST: 'coverage.broadcast',
  COVERAGE_OFFERED: 'coverage.offered',
  COVERAGE_APPROVED: 'coverage.approved',
  COVERAGE_DECLINED: 'coverage.declined',
  COVERAGE_AUTO_APPROVED: 'coverage.auto_approved',
  COVERAGE_EXPIRED: 'coverage.expired',
  /**
   * Un encargado publicó en el grupo que esta persona cubre este turno.
   *
   * Mientras no haya API de WhatsApp, el mensaje lo pega una persona a mano, así
   * que esta entrada es lo único que distingue lo ya anunciado de lo que falta
   * por anunciar: sin ella, el mismo nombre saldría en dos mensajes seguidos.
   */
  COVERAGE_ANNOUNCED: 'coverage.announced',
  TASK_CREATED: 'task.created',
  TASK_CLAIMED: 'task.claimed',
  TASK_RESOLVED: 'task.resolved',
  TASK_AUTO_RESOLVED: 'task.auto_resolved',
  TASK_ESCALATED: 'task.escalated',
  SUPERVISOR_AVAILABLE: 'supervisor.available',
  SUPERVISOR_UNAVAILABLE: 'supervisor.unavailable',
  PARTICIPANT_CREATED: 'participant.created',
  PARTICIPANT_UPDATED: 'participant.updated',
  /**
   * El cambio de número tiene su propia acción porque es el que más cosas
   * arrastra —la ventana de servicio, los envíos pendientes, la identidad en
   * WhatsApp— y mezclado en `participant.updated` no se distinguiría de un
   * cambio de congregación al revisar los reportes.
   */
  PARTICIPANT_PHONE_CHANGED: 'participant.phone_changed',
  /** Pausa o baja: conviene poder listar quién dejó de participar y cuándo. */
  PARTICIPANT_STATUS_CHANGED: 'participant.status_changed',
  PARTICIPANT_OPTED_IN: 'participant.opted_in',
  SPOUSE_LINKED: 'participant.spouse_linked',
  SPOUSE_UNLINKED: 'participant.spouse_unlinked',
  THREAD_OPENED: 'thread.opened',
  THREAD_ANSWERED: 'thread.answered',
  THREAD_CLOSED: 'thread.closed',
  RECURRING_ASSIGNED: 'recurring.assigned',
  RECURRING_UNASSIGNED: 'recurring.unassigned',
  RECURRING_CAPTAIN_SET: 'recurring.captain_set',
  IMPORT_RUN: 'import.run',
  /** Entrada al panel. Con varias cuentas, saber quién entró deja de ser trivial. */
  ADMIN_LOGIN: 'admin.login',
  /** Intento fallido. Se guarda el correo probado y **nunca** la contraseña. */
  ADMIN_LOGIN_FAILED: 'admin.login_failed',
  ADMIN_USER_CREATED: 'admin_user.created',
  ADMIN_USER_UPDATED: 'admin_user.updated',
  /** Un administrador restableció la contraseña de otra cuenta. */
  ADMIN_PASSWORD_RESET: 'admin_user.password_reset',
  /** Cada quien cambió la suya. */
  ADMIN_PASSWORD_CHANGED: 'admin_user.password_changed',
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];

export interface AuditEntry {
  actorType: ActorType;
  actorId?: string | null;
  actorName?: string | null;
  /** Preferir las constantes de AUDIT_ACTIONS; se acepta texto libre por extensibilidad. */
  action: string;
  entity: string;
  entityId?: string | null;
  before?: Prisma.InputJsonValue | null;
  after?: Prisma.InputJsonValue | null;
  metadata?: Prisma.InputJsonValue | null;
}

/**
 * Bitácora de solo inserción. Recibe opcionalmente un cliente de transacción
 * para que el registro se guarde junto con el cambio que documenta.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(entry: AuditEntry, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    try {
      await client.auditLog.create({
        data: {
          actorType: entry.actorType,
          actorId: entry.actorId ?? null,
          actorName: entry.actorName ?? null,
          action: entry.action,
          entity: entry.entity,
          entityId: entry.entityId ?? null,
          before: entry.before ?? Prisma.DbNull,
          after: entry.after ?? Prisma.DbNull,
          metadata: entry.metadata ?? Prisma.DbNull,
        },
      });
    } catch (error) {
      // Fuera de transacción, un fallo de auditoría no debe tumbar la operación
      // de negocio; dentro de una, sí se propaga para no dejar cambios sin rastro.
      if (tx) throw error;
      this.logger.error(
        `No se pudo registrar en bitácora la acción ${entry.action}: ${String(error)}`,
      );
    }
  }

  /** Atajo para acciones ejecutadas por el propio sistema (cron, auto-resolución). */
  async recordSystem(
    action: string,
    entity: string,
    entityId: string | null,
    metadata?: Prisma.InputJsonValue,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    await this.record({ actorType: ActorType.SYSTEM, action, entity, entityId, metadata }, tx);
  }
}
