/**
 * MONTOS EN GUARANÍES: extracción y comparación contra el respaldo del turno
 *
 * Origen: revisión de seguridad (MEDIUM) de la ingesta de manuales de SeguroLoTengo. El
 * asistente puede citar precios tal como aparecen en la pantalla /plan (decisión del
 * propietario del 25-oct-2026), pero un modelo de lenguaje puede inventar o calcular una
 * cifra. La compuerta `monto_sin_respaldo` (salida.ts) usa estas dos funciones para exigir
 * que cada monto en guaraníes de la respuesta figure COMO NÚMERO COMPLETO en los fragmentos
 * que se inyectaron en ese turno.
 *
 * Todo se compara sobre texto `normalizar`ado (NFKD, minúsculas, sin tildes, espacios
 * colapsados, dígitos y espacios de ancho completo o no separables pasan a ASCII). El valor
 * canónico es una cadena de dígitos sin separadores de miles, sin ceros a la izquierda y con
 * el multiplicador («mil», «millón», «millones») ya aplicado.
 *
 * Las expresiones son lineales: sin cuantificadores anidados y con lookarounds que impiden
 * empezar un número en medio de otro, de modo que un texto adversario largo no las degrada.
 *
 * Qué NO garantiza (límites conocidos, documentados en docs/ARQUITECTURA.md):
 *  - Aritmética: un monto calculado que además figure en el respaldo por casualidad pasa.
 *  - Montos sin moneda: «50 mil» o «medio millón» no se detectan; tampoco los números sin
 *    símbolo (cédula, teléfono, fechas, porcentajes, plazos, edades), a propósito.
 *  - Mezcla de columnas: «VIVE cuesta Gs. 575.000», siendo 575.000 el precio de VIVE+,
 *    pasa porque el monto existe en el respaldo; no se verifica a qué plan pertenece.
 *  - Un manual desactualizado respecto de producción: la compuerta compara contra el manual,
 *    no contra el sistema de precios.
 *  - Los resultados de herramientas no cuentan como respaldo.
 */
import { normalizar } from './vocabulario.js';

/** Valor devuelto por `extraerMontos` cuando el monto no tiene una forma entera válida. */
export const MONTO_INVALIDO = 'invalido';

/** Exponente decimal de cada multiplicador. */
const EXPONENTE: Record<string, number> = { mil: 3, millon: 6, millones: 6 };

/** Número con miles (separados por punto y, si `conEspacio`, por espacio) o corrido. */
const numero = (conEspacio: boolean): string => String.raw`\d{1,3}(?:[${conEspacio ? '. ' : '.'}]\d{3})+(?!\d)|\d+`;
const DECIMAL = String.raw`(?:,(\d+))?`;
const MULTIPLICADOR = String.raw`(?:\s?(millones|millon|mil)(?![a-z]))?`;
/** No empezar en medio de otro número («150.000» no contiene «50.000»). */
const INICIO = String.raw`(?<!\d)(?<!\d[.,])`;

/** Convierte las partes de un número a su valor canónico, o a `null` si no es entero. */
function canonico(entero: string, decimal: string | undefined, multiplicador: string | undefined): string | null {
  const exp = multiplicador ? (EXPONENTE[multiplicador] ?? 0) : 0;
  const dec = decimal ?? '';
  if (dec.length > exp) return null;
  const digitos = (entero.replace(/[. ]/g, '') + dec.padEnd(exp, '0')).replace(/^0+(?=\d)/, '');
  return digitos === '' ? '0' : digitos;
}

const MONTO_PREFIJO = new RegExp(String.raw`(?<![a-z])(?:gs\.?|₲)\s?(${numero(true)})${DECIMAL}${MULTIPLICADOR}`, 'g');
const MONTO_SUFIJO = new RegExp(
  String.raw`${INICIO}(${numero(true)})${DECIMAL}${MULTIPLICADOR}(?:\s?de)?\s?(?:guaranies|gs(?![a-z])|₲)`,
  'g',
);

/**
 * Montos con marcador de moneda (prefijo `Gs`/`Gs.`/`₲` o sufijo `guaraníes`/`Gs`/`₲`).
 * Devuelve el valor canónico de cada uno, o `'invalido'` si trae decimales que el
 * multiplicador no explica («Gs. 1,5» o «Gs. 1,5555 mil»).
 */
export function extraerMontos(texto: string): string[] {
  const n = normalizar(texto);
  const montos: string[] = [];
  for (const re of [MONTO_PREFIJO, MONTO_SUFIJO]) {
    for (const m of n.matchAll(re)) {
      montos.push(canonico(m[1] ?? '', m[2], m[3]) ?? MONTO_INVALIDO);
    }
  }
  return montos;
}

const TOKEN_ESPACIO = new RegExp(String.raw`${INICIO}(${numero(true)})${DECIMAL}${MULTIPLICADOR}`, 'g');
const TOKEN_PUNTO = new RegExp(String.raw`${INICIO}(${numero(false)})${DECIMAL}${MULTIPLICADOR}`, 'g');

/**
 * Todos los números completos del respaldo, con o sin símbolo de moneda. Se leen con y sin
 * el espacio como separador de miles, para que «Gs. 390.000 100 días» no oculte el 390.000.
 * Un número con decimales que no encajan («390.000,5») se guarda con su coma y nunca iguala
 * a un entero.
 */
export function numerosDelRespaldo(fragmentos: readonly string[]): Set<string> {
  const valores = new Set<string>();
  for (const f of fragmentos) {
    const n = normalizar(f);
    for (const re of [TOKEN_ESPACIO, TOKEN_PUNTO]) {
      for (const m of n.matchAll(re)) {
        const entero = m[1] ?? '';
        const c = canonico(entero, m[2], m[3]);
        valores.add(c ?? `${entero.replace(/[. ]/g, '').replace(/^0+(?=\d)/, '')},${m[2] ?? ''}`);
      }
    }
  }
  return valores;
}
