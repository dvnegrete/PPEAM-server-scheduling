import { shiftCancelReasonText } from './shift-cancellation.service';

describe('shiftCancelReasonText', () => {
  it('usa la etiqueta del motivo', () => {
    expect(shiftCancelReasonText('sin_minimo')).toBe('No se completó el mínimo de participantes');
  });

  it('agrega el detalle después de un punto medio', () => {
    expect(shiftCancelReasonText('decision', '  lluvia ')).toBe(
      'Decisión de los encargados · lluvia',
    );
  });

  it('ignora un detalle vacío', () => {
    expect(shiftCancelReasonText('no_llegaron', '   ')).toBe('No llegaron los participantes');
  });
});
