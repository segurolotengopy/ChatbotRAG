/**
 * MONTOS EN GUARANÍES: extracción y comparación contra el respaldo del turno
 *
 * Origen: revisión de seguridad (MEDIUM) de la ingesta de manuales de SeguroLoTengo. El
 * asistente puede citar precios tal como aparecen en la pantalla /plan (decisión del
 * propietario del 25-oct-2026), pero un modelo de lenguaje puede inventar o calcular una
 * cifra. La compuerta `monto_sin_respaldo` (salida.ts) usa estas funciones para exigir que
 * cada monto de la respuesta figure COMO NÚMERO COMPLETO en los fragmentos inyectados en ese
 * turno.
 *
 * Cómo lee: primero `limpiarParaMontos` quita los caracteres de formato (\p{Cf}: espacio de
 * ancho cero, guion blando…) y lleva los dígitos de cualquier alfabeto (\p{Nd}) a ASCII;
 * luego `normalizar`. Después recorre el texto UNA vez buscando «bloques numéricos»
 * (`\d[\d.,]*`), los valida contra la forma legítima (miles con punto y coma decimal, o un
 * solo separador de espacio entre grupos de tres) y mira un trecho acotado antes y después
 * para el marcador de moneda y el multiplicador. Un solo recorrido, sin volver a escanear:
 * el costo es lineal en el largo del texto.
 *
 * Qué es un monto en la respuesta:
 *  - un número con marcador de moneda: prefijo `Gs`, `G`, `PYG`, `G$`, `guaraníes` o `₲`
 *    (con `.`, `:`, `-` o `(` opcionales entre el marcador y la cifra) o sufijo
 *    `guaraníes`, `Gs`, `PYG` o `₲`;
 *  - Y TAMBIÉN, aunque no lleve marcador, todo número con separador de miles de puntos
 *    (`1.234.567`): falla cerrado. Esto alcanza a una cédula escrita con puntos; se acepta,
 *    porque la cédula la bloquea la compuerta de entrada. NO alcanza a separadores de
 *    espacio: los teléfonos («+595 991 478 468») y el texto de derivación no son montos.
 *  - Un bloque ilegible junto a un marcador («Gs. 1.5 millones», «Gs. 390.00»,
 *    «Gs. 1.000.0000») es `'invalido'` y se reemplaza; nunca se lee solo su parte inicial.
 *
 * Valor canónico: dígitos sin separadores ni ceros a la izquierda, con el multiplicador
 * («mil», «millón», «millones») aplicado; la coma decimal en ceros («,00») se descarta. Un
 * decimal que no encaja («390.000,50») se compara literal: solo respalda otro «390.000,50».
 *
 * Del respaldo cuentan los números con marcador de moneda y los de 4 o más dígitos
 * canónicos; no «7», «100» o «595», para que un plazo no respalde un monto de igual cifra.
 *
 * Qué NO garantiza (límites conocidos, también en docs/ARQUITECTURA.md):
 *  - Aritmética: un monto calculado que además figure en el respaldo por casualidad pasa.
 *  - Montos sin marcador en cifras o palabras: «390 mil», «trescientos noventa mil»,
 *    «medio millón», «390.000 pesos»; tampoco los números sin puntos ni marcador.
 *  - Homóglifos de otros alfabetos en el marcador («Gѕ», con «ѕ» cirílica) y números
 *    partidos entre dos mensajes.
 *  - Mezcla de columnas: «VIVE cuesta Gs. 575.000», siendo de VIVE+, pasa porque el monto
 *    existe en el respaldo; no se verifica a qué plan pertenece.
 *  - Un manual desactualizado respecto de producción.
 *  - Los resultados de herramientas no cuentan como respaldo.
 */
import { normalizar } from './vocabulario.js';

/** Valor devuelto por `extraerMontos` cuando el monto es ilegible. */
export const MONTO_INVALIDO = 'invalido';

/** Exponente decimal de cada multiplicador. */
const EXPONENTE: Record<string, number> = { mil: 3, millon: 6, millones: 6 };

/**
 * Quita los caracteres de formato (\p{Cf}) y lleva a ASCII los dígitos de cualquier alfabeto
 * (\p{Nd}: árabe-índicos, devanagari…). Los bloques \p{Nd} son de diez dígitos contiguos que
 * empiezan en el cero, así que el valor es la distancia al inicio de la racha, módulo 10.
 */
export function limpiarParaMontos(texto: string): string {
  const sinFormato = texto.replace(/\p{Cf}/gu, '');
  return sinFormato.replace(/\p{Nd}/gu, (c) => {
    const cp = c.codePointAt(0) ?? 0;
    if (cp < 0x80) return c;
    let inicio = cp;
    while (inicio > 0 && cp - inicio < 50 && /\p{Nd}/u.test(String.fromCodePoint(inicio - 1))) inicio--;
    return String((cp - inicio) % 10);
  });
}

interface Lectura {
  /** Valor canónico; `null` si el bloque numérico es ilegible. */
  valor: string | null;
  /** Lleva marcador de moneda antes o después. */
  marcado: boolean;
  /** Tiene la forma `1.234…` con separador de miles de puntos. */
  conPuntos: boolean;
}

const BLOQUE = /\d[\d.,]*/g;
const FORMA_VALIDA = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d+))?$/;
const GRUPO_ESPACIO = / (\d{3})(?![.,]?\d)/y;
const MULTIPLICADOR = /\s?(millones|millon|mil)(?![a-z])/y;
const NO_SIGUE_CIFRA = String.raw`(?!\s?[.:\-(]?\s?\d)`;
const MARCADOR_PREFIJO = /(?<![a-z])(?:gs?\.?|pyg|g\$|guaranies|₲)\s?[.:\-(]?\s?$/;
const MARCADOR_SUFIJO = new RegExp(String.raw`^(?:\s?de)?\s?(?:guaranies|gs(?![a-z])${NO_SIGUE_CIFRA}|pyg(?![a-z])${NO_SIGUE_CIFRA}|₲)`);

function canonico(entero: string, decimal: string | undefined, exp: number): string {
  const sinCeros = (s: string): string => s.replace(/^0+(?=\d)/, '');
  const dec = decimal && !/^0+$/.test(decimal) ? decimal : '';
  if (dec.length > exp) return `${sinCeros(entero)},${dec}x${exp}`;
  return sinCeros(entero + dec.padEnd(exp, '0'));
}

/** Un solo recorrido del texto ya limpio y normalizado. */
function leerNumeros(n: string): Lectura[] {
  const lecturas: Lectura[] = [];
  const re = new RegExp(BLOQUE.source, 'g');
  for (let m = re.exec(n); m !== null; m = re.exec(n)) {
    const inicio = m.index;
    let bloque = m[0].replace(/[.,]+$/, '');
    let fin = inicio + bloque.length;
    // Un solo separador por número: el espacio solo agrupa un número sin puntos ni coma.
    if (/^\d{1,3}$/.test(bloque)) {
      for (;;) {
        GRUPO_ESPACIO.lastIndex = fin;
        const g = GRUPO_ESPACIO.exec(n);
        if (!g) break;
        bloque += g[1] ?? '';
        fin = GRUPO_ESPACIO.lastIndex;
      }
    }
    re.lastIndex = fin;
    const forma = FORMA_VALIDA.exec(bloque);
    MULTIPLICADOR.lastIndex = fin;
    const mult = forma ? MULTIPLICADOR.exec(n) : null;
    const finMult = mult ? MULTIPLICADOR.lastIndex : fin;
    const marcado =
      MARCADOR_PREFIJO.test(n.slice(Math.max(0, inicio - 16), inicio)) || MARCADOR_SUFIJO.test(n.slice(finMult, finMult + 32));
    if (!forma) {
      lecturas.push({ valor: null, marcado, conPuntos: false });
      continue;
    }
    const entero = (forma[1] ?? '').replace(/\./g, '');
    lecturas.push({
      valor: canonico(entero, forma[2], mult ? (EXPONENTE[mult[1] ?? ''] ?? 0) : 0),
      marcado,
      conPuntos: (forma[1] ?? '').includes('.'),
    });
    re.lastIndex = Math.max(re.lastIndex, finMult);
  }
  return lecturas;
}

const preparar = (texto: string): string => normalizar(limpiarParaMontos(texto));

/**
 * Montos de la respuesta: números con marcador de moneda y todo número con miles de puntos.
 * Devuelve el valor canónico de cada uno, o `'invalido'` si el bloque junto al marcador es
 * ilegible. Ver la cabecera para los límites.
 */
export function extraerMontos(texto: string): string[] {
  const montos: string[] = [];
  for (const l of leerNumeros(preparar(texto))) {
    if (l.valor === null) {
      if (l.marcado) montos.push(MONTO_INVALIDO);
    } else if (l.marcado || l.conPuntos) {
      montos.push(l.valor);
    }
  }
  return montos;
}

/**
 * Números del respaldo que pueden respaldar un monto: los que llevan marcador de moneda y
 * los de 4 o más dígitos. Un bloque ilegible no respalda nada.
 */
export function numerosDelRespaldo(fragmentos: readonly string[]): Set<string> {
  const valores = new Set<string>();
  for (const f of fragmentos) {
    for (const l of leerNumeros(preparar(f))) {
      if (l.valor !== null && (l.marcado || l.valor.length >= 4)) valores.add(l.valor);
    }
  }
  return valores;
}
