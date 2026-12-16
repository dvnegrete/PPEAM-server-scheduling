/**
 * Motivos por los que un participante cancela un turno.
 *
 * Se guarda el **código**, no la etiqueta: es lo que un informe agrupa y cuenta,
 * y así una etiqueta se puede corregir sin tocar lo ya registrado. Por eso un
 * código nunca se renombra ni se borra; si deja de ofrecerse, se marca como no
 * seleccionable y se sigue pudiendo leer.
 */
const CANCEL_REASONS = [
  { code: 'enfermedad', label: 'Enfermedad', selectable: true },
  // Conserva el código anterior a «Trabajo Seglar» para que las bajas ya
  // registradas caigan en el mismo grupo.
  { code: 'trabajo', label: 'Trabajo Seglar', selectable: true },
  { code: 'asamblea', label: 'Asamblea', selectable: true },
  { code: 'clases_reunion_prec', label: 'Clases ESP o Reunión Prec.', selectable: true },
  { code: 'asunto_personal', label: 'Asunto Personal', selectable: true },
  { code: 'campana_predicacion', label: 'Campaña Predicación', selectable: true },
  { code: 'reunion_asignacion_cong', label: 'Reunión o Asignación de Cong.', selectable: true },
  { code: 'visita_circuito', label: 'Visita de Circuito', selectable: true },
  { code: 'otro', label: 'Otro', selectable: true },
  // Ya no se ofrece, pero hay bajas registradas con él.
  { code: 'viaje', label: 'Viaje', selectable: false },
  // Los pone el sistema al pausar o dar de baja a un participante.
  { code: 'pausa', label: 'Pausa del participante', selectable: false },
  { code: 'baja', label: 'Baja del participante', selectable: false },
] as const;

/** Los que el panel ofrece en la lista; los únicos que acepta al cancelar. */
export const SELECTABLE_CANCEL_REASON_CODES: string[] = CANCEL_REASONS.filter(
  (reason) => reason.selectable,
).map((reason) => reason.code);

const LABELS = new Map<string, string>(CANCEL_REASONS.map((reason) => [reason.code, reason.label]));

/** La etiqueta de un código; si no lo conoce, el código tal cual. */
export function cancelReasonLabel(code: string): string {
  return LABELS.get(code) ?? code;
}
