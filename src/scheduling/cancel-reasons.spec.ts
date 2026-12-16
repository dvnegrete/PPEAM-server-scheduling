import { cancelReasonLabel, SELECTABLE_CANCEL_REASON_CODES } from './cancel-reasons';

describe('Motivos de cancelación', () => {
  it('ofrece las nueve opciones de la lista, en orden', () => {
    expect(SELECTABLE_CANCEL_REASON_CODES.map(cancelReasonLabel)).toEqual([
      'Enfermedad',
      'Trabajo Seglar',
      'Asamblea',
      'Clases ESP o Reunión Prec.',
      'Asunto Personal',
      'Campaña Predicación',
      'Reunión o Asignación de Cong.',
      'Visita de Circuito',
      'Otro',
    ]);
  });

  it('conserva el código «trabajo» para agrupar las bajas ya registradas', () => {
    expect(SELECTABLE_CANCEL_REASON_CODES).toContain('trabajo');
  });

  it('ya no ofrece «viaje», pero lo sigue nombrando', () => {
    expect(SELECTABLE_CANCEL_REASON_CODES).not.toContain('viaje');
    expect(cancelReasonLabel('viaje')).toBe('Viaje');
  });

  it('no ofrece los motivos que pone el sistema', () => {
    expect(SELECTABLE_CANCEL_REASON_CODES).not.toContain('pausa');
    expect(SELECTABLE_CANCEL_REASON_CODES).not.toContain('baja');
    expect(cancelReasonLabel('baja')).toBe('Baja del participante');
  });

  it('devuelve el código tal cual si no lo conoce', () => {
    expect(cancelReasonLabel('desconocido')).toBe('desconocido');
  });
});
