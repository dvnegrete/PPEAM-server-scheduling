import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ActorType, ShiftStatus } from '@prisma/client';
import { AUDIT_ACTIONS, AuditService } from '../audit/audit.service';
import { TimeService } from '../common/time/time.service';
import { PrismaService } from '../prisma/prisma.service';
import type { Actor } from './recurring-assignments.service';
import { OCCUPYING_STATUSES, ShiftsService } from './shifts.service';

/** Por qué se cancela un turno completo. */
export const SHIFT_CANCEL_REASONS = {
  sin_minimo: 'No se completó el mínimo de participantes',
  no_llegaron: 'No llegaron los participantes',
  decision: 'Decisión de los encargados',
} as const;

export type ShiftCancelReasonCode = keyof typeof SHIFT_CANCEL_REASONS;
export const SHIFT_CANCEL_REASON_CODES = Object.keys(
  SHIFT_CANCEL_REASONS,
) as ShiftCancelReasonCode[];

/** Lo que guarda el bot del encargado al cancelar un turno por falta de gente. */
export const BOT_SHIFT_CANCEL_REASON = 'Sin personal suficiente';
/** Lo que el bot pone a cada persona del turno que cancela: estaba, no faltó. */
export const BOT_ASSIGNMENT_CANCEL_REASON = 'Turno cancelado por falta de participantes';

/**
 * El código del motivo a partir del texto guardado en el turno.
 *
 * El turno no tiene columna para el código, así que se reconoce por la
 * etiqueta con la que empieza el texto. Lo del bot cuenta como falta del
 * mínimo, y cualquier otro texto, como decisión de los encargados.
 */
export function shiftCancelReasonCode(cancelledReason: string | null): ShiftCancelReasonCode {
  const texto = cancelledReason?.trim() ?? '';
  if (texto === BOT_SHIFT_CANCEL_REASON) return 'sin_minimo';
  const code = SHIFT_CANCEL_REASON_CODES.find(
    (candidate) =>
      texto === SHIFT_CANCEL_REASONS[candidate] ||
      texto.startsWith(`${SHIFT_CANCEL_REASONS[candidate]} · `),
  );
  return code ?? 'decision';
}

/**
 * El texto que se guarda en `cancelledReason`: «Decisión de los encargados · lluvia».
 *
 * El turno no tiene columna para el código, así que el motivo va redactado; el
 * código queda en la bitácora, que es de donde lo sacaría un reporte.
 */
export function shiftCancelReasonText(code: ShiftCancelReasonCode, detail?: string | null): string {
  const extra = detail?.trim();
  return extra ? `${SHIFT_CANCEL_REASONS[code]} · ${extra}` : SHIFT_CANCEL_REASONS[code];
}

export interface ShiftCancelResult {
  /** Turnos que esta llamada canceló. */
  cancelled: number;
  /** Los que ya estaban cancelados: no se tocan ni se registran otra vez. */
  alreadyCancelled: number;
}

export interface ShiftReactivateResult {
  reactivated: number;
  /** Los que no estaban cancelados. */
  notCancelled: number;
  /**
   * Bajas que siguen registradas en los turnos reactivados.
   *
   * Reactivar no devuelve a nadie: una baja pudo ser real. Importa sobre todo
   * con los turnos que canceló el bot del encargado, que da de baja a cada
   * persona; el panel lo avisa para que se vuelva a sentar a quien corresponda.
   */
  cancelledAssignments: number;
}

/**
 * Cancela o reactiva turnos completos desde el panel.
 *
 * A diferencia del bot del encargado, **no toca las asignaciones**: quienes
 * estaban en el turno siguen ahí y no cuentan como cancelación personal, así que
 * reactivar lo devuelve tal como estaba. Tampoco publica el evento de turno
 * cancelado: el aviso lo da el encargado en el grupo, y así no se encola ningún
 * mensaje de WhatsApp.
 *
 * Se permite en turnos pasados, para dejar constancia de que no se hizo.
 */
@Injectable()
export class ShiftCancellationService {
  private readonly logger = new Logger(ShiftCancellationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly time: TimeService,
    private readonly audit: AuditService,
    private readonly shifts: ShiftsService,
  ) {}

  async cancel(
    locationId: string,
    shiftIds: string[],
    params: { reasonCode: ShiftCancelReasonCode; reason?: string | null },
    actor: Actor,
  ): Promise<ShiftCancelResult> {
    const { shifts, timezone } = await this.loadShifts(locationId, shiftIds);
    const now = this.time.now();
    const cancelledReason = shiftCancelReasonText(params.reasonCode, params.reason);
    const detail = params.reason?.trim() || null;

    let cancelled = 0;
    for (const shift of shifts) {
      if (shift.status === ShiftStatus.CANCELLED) continue;

      await this.prisma.$transaction(async (tx) => {
        await tx.shift.update({
          where: { id: shift.id },
          data: { status: ShiftStatus.CANCELLED, cancelledAt: now, cancelledReason },
        });

        const assigned = await tx.assignment.count({
          where: { shiftId: shift.id, status: { in: OCCUPYING_STATUSES } },
        });

        await this.audit.record(
          {
            actorType: ActorType.ADMIN,
            actorId: actor.id ?? null,
            actorName: actor.name ?? null,
            action: AUDIT_ACTIONS.SHIFT_CANCELLED,
            entity: 'Shift',
            entityId: shift.id,
            before: { status: shift.status },
            after: {
              status: ShiftStatus.CANCELLED,
              reason: cancelledReason,
              reasonCode: params.reasonCode,
            },
            metadata: {
              shiftId: shift.id,
              shiftLabel: this.shifts.label(shift, timezone),
              reasonCode: params.reasonCode,
              detail,
              assigned,
              late: shift.startsAt <= now,
            },
          },
          tx,
        );
      });
      cancelled += 1;
    }

    this.logger.log(`Se cancelaron ${cancelled} turno(s): ${cancelledReason}`);
    return { cancelled, alreadyCancelled: shifts.length - cancelled };
  }

  async reactivate(
    locationId: string,
    shiftIds: string[],
    actor: Actor,
  ): Promise<ShiftReactivateResult> {
    const { shifts, timezone } = await this.loadShifts(locationId, shiftIds);

    let reactivated = 0;
    let cancelledAssignments = 0;
    for (const shift of shifts) {
      if (shift.status !== ShiftStatus.CANCELLED) continue;

      await this.prisma.$transaction(async (tx) => {
        await tx.shift.update({
          where: { id: shift.id },
          data: { status: ShiftStatus.PLANNED, cancelledAt: null, cancelledReason: null },
        });
        // `recomputeStatus` no toca un turno cancelado; ya reabierto, lo deja en
        // OPEN o FULL según quién sigue en él.
        const status = await this.shifts.recomputeStatus(shift.id, tx);

        const stillCancelled = await tx.assignment.count({
          where: { shiftId: shift.id, status: { notIn: OCCUPYING_STATUSES } },
        });
        cancelledAssignments += stillCancelled;

        await this.audit.record(
          {
            actorType: ActorType.ADMIN,
            actorId: actor.id ?? null,
            actorName: actor.name ?? null,
            action: AUDIT_ACTIONS.SHIFT_REACTIVATED,
            entity: 'Shift',
            entityId: shift.id,
            before: { status: ShiftStatus.CANCELLED, reason: shift.cancelledReason },
            after: { status },
            metadata: {
              shiftId: shift.id,
              shiftLabel: this.shifts.label(shift, timezone),
            },
          },
          tx,
        );
      });
      reactivated += 1;
    }

    return { reactivated, notCancelled: shifts.length - reactivated, cancelledAssignments };
  }

  /** Los turnos pedidos, verificando que todos sean de este punto. */
  private async loadShifts(locationId: string, shiftIds: string[]) {
    const ids = [...new Set(shiftIds)];
    const location = await this.prisma.location.findUniqueOrThrow({
      where: { id: locationId },
      select: { timezone: true },
    });
    const shifts = await this.prisma.shift.findMany({
      where: { id: { in: ids }, locationId },
      orderBy: { startsAt: 'asc' },
    });
    if (shifts.length !== ids.length) {
      throw new BadRequestException('Alguno de esos turnos no existe o no es de este punto');
    }
    return { shifts, timezone: location.timezone };
  }
}
