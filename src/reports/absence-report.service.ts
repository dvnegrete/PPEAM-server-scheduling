import { BadRequestException, Injectable } from '@nestjs/common';
import { AssignmentStatus } from '@prisma/client';
import { DateTime } from 'luxon';
import { TimeService } from '../common/time/time.service';
import { PrismaService } from '../prisma/prisma.service';
import { BOT_ASSIGNMENT_CANCEL_REASON } from '../scheduling/shift-cancellation.service';
import { OCCUPYING_STATUSES } from '../scheduling/shifts.service';
import { type AbsenceMonth, type AbsenceShift, buildAbsenceMonth } from './absence-grid';

/** Meses que admite un solo reporte. */
export const ABSENCE_REPORT_MAX_MONTHS = 12;

export interface YearMonth {
  year: number;
  month: number;
}

export interface AbsenceReport {
  months: AbsenceMonth[];
}

/**
 * Reporte de ausencias por turno: por cada mes, una tabla de semanas por días
 * con los lugares que les faltaron a los turnos para llegar a su cupo.
 *
 * Solo cuentan los turnos que ya empezaron: uno futuro todavía puede llenarse.
 * Lee de las asignaciones y del estado del turno, no de la bitácora: lo que
 * importa es cómo quedó cada turno.
 */
@Injectable()
export class AbsenceReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly time: TimeService,
  ) {}

  async absences(locationId: string, from: YearMonth, to: YearMonth): Promise<AbsenceReport> {
    const meses = (to.year - from.year) * 12 + (to.month - from.month) + 1;
    if (meses < 1) {
      throw new BadRequestException('El mes final no puede ser anterior al inicial');
    }
    if (meses > ABSENCE_REPORT_MAX_MONTHS) {
      throw new BadRequestException(
        `Un reporte abarca como máximo ${ABSENCE_REPORT_MAX_MONTHS} meses`,
      );
    }

    // `date` es la fecha local del turno a medianoche UTC, así que se filtra
    // por fecha sin pasar por la zona horaria del punto.
    const shifts = await this.prisma.shift.findMany({
      where: {
        locationId,
        startsAt: { lte: this.time.now() },
        date: {
          gte: new Date(Date.UTC(from.year, from.month - 1, 1)),
          lt: new Date(Date.UTC(to.year, to.month, 1)),
        },
      },
      select: {
        date: true,
        status: true,
        startMinute: true,
        endMinute: true,
        capacity: true,
        cancelledReason: true,
        assignments: { select: { status: true, cancelReason: true } },
      },
      orderBy: [{ date: 'asc' }, { startMinute: 'asc' }],
    });

    const porMes = new Map<string, AbsenceShift[]>();
    for (const shift of shifts) {
      const delBot = shift.assignments.filter(
        (a) =>
          a.status === AssignmentStatus.CANCELLED &&
          a.cancelReason === BOT_ASSIGNMENT_CANCEL_REASON,
      ).length;
      const key = `${shift.date.getUTCFullYear()}-${shift.date.getUTCMonth() + 1}`;
      const lista = porMes.get(key) ?? [];
      lista.push({
        date: shift.date,
        status: shift.status,
        range: this.time.formatRange12(shift.startMinute, shift.endMinute),
        capacity: shift.capacity,
        cancelledReason: shift.cancelledReason,
        botCancellations: delBot,
        occupying: shift.assignments.filter((a) => OCCUPYING_STATUSES.includes(a.status)).length,
      });
      porMes.set(key, lista);
    }

    const months: AbsenceMonth[] = [];
    for (let i = 0; i < meses; i += 1) {
      const fecha = DateTime.utc(from.year, from.month, 1).plus({ months: i });
      const label = fecha.setLocale('es-MX').toFormat('LLLL yyyy');
      months.push(
        buildAbsenceMonth(
          fecha.year,
          fecha.month,
          label.charAt(0).toUpperCase() + label.slice(1),
          porMes.get(`${fecha.year}-${fecha.month}`) ?? [],
        ),
      );
    }

    return { months };
  }
}
