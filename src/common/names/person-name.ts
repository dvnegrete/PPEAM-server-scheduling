/**
 * Composición del nombre de una persona.
 *
 * El nombre vive separado en tres campos porque en un padrón hispano hacen falta
 * los tres: ordenar por apellido paterno, saber cuál es el nombre de pila para
 * saludar, y distinguir un nombre compuesto de un segundo apellido. Componerlo
 * para mostrar es, por tanto, una decisión de presentación, y vive aquí en lugar
 * de repetirse en cada pantalla y cada mensaje.
 */

export interface PersonName {
  firstName: string;
  paternalSurname: string;
  maternalSurname?: string | null;
  /** Cómo prefiere que se le llame. Gana sobre la composición automática. */
  displayName?: string | null;
}

/**
 * Para padrones y reportes: `López Pérez, Ana María`.
 * Los apellidos van primero para poder recorrer una lista con la vista.
 */
export function formalName(person: PersonName): string {
  const apellidos = [person.paternalSurname, person.maternalSurname]
    .filter((parte): parte is string => Boolean(parte?.trim()))
    .join(' ');

  return apellidos ? `${apellidos}, ${person.firstName}` : person.firstName;
}

/**
 * Para el tablero y los mensajes: `Ana María López`, o el nombre que la persona
 * eligió si lo capturó.
 */
export function displayName(person: PersonName): string {
  const elegido = person.displayName?.trim();
  if (elegido) return elegido;

  return [person.firstName, person.paternalSurname]
    .filter((parte): parte is string => Boolean(parte?.trim()))
    .join(' ');
}

/**
 * Nombre completo, en el orden del habla: `Ana María López Pérez`.
 * Para cuando hace falta identificar sin ambigüedad, como en la bitácora.
 */
export function fullName(person: PersonName): string {
  return [person.firstName, person.paternalSurname, person.maternalSurname]
    .filter((parte): parte is string => Boolean(parte?.trim()))
    .join(' ');
}

/**
 * Con qué se saluda a alguien: `Hola, Ana`.
 *
 * Antes se obtenía partiendo el nombre completo por el primer espacio, lo que
 * acertaba por casualidad y fallaba con un apellido al frente. Ahora sale del
 * campo que corresponde, y si la persona eligió cómo llamarse, se respeta.
 */
export function greetingName(person: PersonName): string {
  const elegido = person.displayName?.trim();
  if (elegido) return elegido.split(/\s+/)[0];

  return person.firstName.trim().split(/\s+/)[0];
}

/**
 * Para el rol del mes que se comparte en el grupo: `Ana María López`, o
 * `María G. Cortés` si con los dos nombres no cabe junto al teléfono.
 *
 * Sale siempre del nombre de pila, con dos nombres como máximo, y del apellido
 * paterno. No usa el nombre elegido: en el rol todos deben poder reconocerse por
 * el mismo criterio, y un apodo no ayuda a quien busca a alguien en su teléfono.
 */
export function rosterName(person: PersonName): string {
  const [primero, segundo] = person.firstName.trim().split(/\s+/);
  const apellido = person.paternalSurname.trim();
  const completo = [primero, segundo, apellido].filter(Boolean).join(' ');
  if (!segundo || completo.length <= ROSTER_NAME_MAX) return completo;

  // En la imagen el nombre y el teléfono van en la misma línea; un nombre largo
  // los partiría en dos. El segundo nombre es lo que menos ayuda a reconocer a
  // alguien, así que se queda en su inicial: «María G. Cortés».
  return [primero, `${segundo[0].toUpperCase()}.`, apellido].filter(Boolean).join(' ');
}

/**
 * Para el mensaje de confirmaciones que se pega en el grupo:
 * `María Guadalupe Olivares E.`
 *
 * Hasta dos nombres de pila, el apellido paterno completo y solo la inicial del
 * materno. Basta para que nadie dude entre dos participantes que se llamen igual
 * sin publicar el nombre completo en un chat. No usa el nombre elegido, por el
 * mismo motivo que el rol del mes.
 */
export function confirmationName(person: PersonName): string {
  const nombres = person.firstName.trim().split(/\s+/).slice(0, 2);
  const materno = person.maternalSurname?.trim();
  const inicial = materno ? `${materno[0].toUpperCase()}.` : '';
  return [...nombres, person.paternalSurname.trim(), inicial].filter(Boolean).join(' ');
}

/**
 * Largo a partir del cual se abrevia el segundo nombre en el rol: lo que cabe
 * junto al teléfono en una columna de la imagen. «Ana María López» (15) cabe.
 */
const ROSTER_NAME_MAX = 16;

/** Orden de un padrón: apellido paterno, materno y luego nombre. */
export const PADRON_ORDER = [
  { paternalSurname: 'asc' },
  { maternalSurname: 'asc' },
  { firstName: 'asc' },
] as const;
