/**
 * PRUEBA DE LA COMPUERTA `monto_sin_respaldo` Y DE `montos.ts`
 *
 * Origen: revisión de seguridad (MEDIUM) de la ingesta de manuales de SeguroLoTengo. Se prueba
 * en las tres direcciones: que deje pasar un monto respaldado, que reemplace uno ausente o
 * calculado, y que NO toque números que no son montos (cédula, teléfono, plazos, edades).
 *
 * Qué NO garantiza: los límites documentados en `montos.ts` (aritmética, montos sin moneda,
 * mezcla de columnas entre planes, manual desactualizado). Dos de ellos se fijan aquí como
 * pruebas que PASAN para que un cambio futuro de comportamiento sea visible.
 */
import { describe, expect, it } from 'vitest';
import { validarConfiguracion } from '../configuracion/cargar.js';
import { resolverConfiguracion } from '../configuracion/perfiles.js';
import { CONFIG_PRUEBA } from '../pruebas/configuracion-prueba.js';
import { extraerMontos, numerosDelRespaldo } from './montos.js';
import { aplicarCompuertasSalida } from './salida.js';

function efectiva(compuertas: string[] = ['monto_sin_respaldo']) {
  return resolverConfiguracion(
    validarConfiguracion({ ...CONFIG_PRUEBA, seguridad: { ...CONFIG_PRUEBA.seguridad, compuertasSalida: compuertas } }),
    null,
  );
}
const config = efectiva();
const reemplazo = `${config.mensajes.fueraDeAlcance} ${config.mensajes.derivacion}`.trim();

function correr(texto: string, respaldo?: readonly string[]) {
  return aplicarCompuertasSalida(texto, respaldo === undefined ? { config } : { config, respaldo });
}

describe('monto_sin_respaldo: deja pasar lo respaldado', () => {
  const casos: Array<[string, string, string[]]> = [
    ['monto presente', 'El plan cuesta Gs. 390.000 al año.', ['Plan Esencial: Gs. 390.000 por año.']],
    ['monto repetido', 'Son Gs. 390.000, es decir, Gs. 390.000 en total.', ['Gs. 390.000']],
    ['sufijo guaraníes', 'Cuesta 390.000 guaraníes.', ['Gs. 390.000']],
    ['sin puntos', 'Cuesta Gs 390000.', ['Gs. 390.000']],
    ['millones contra cifra completa', 'La suma es de 50 millones de guaraníes.', ['Suma asegurada: Gs. 50.000.000']],
    ['decimal con millones', 'La suma es de Gs. 1,5 millones.', ['Gs. 1.500.000']],
    ['dígitos de ancho completo', 'Cuesta Gs. ３９０.０００ al año.', ['Gs. 390.000']],
    ['espacio no separable', 'Cuesta Gs. 390.000 al año.', ['Gs. 390.000']],
    ['respaldo con espacios', 'Cuesta Gs. 390.000.', ['Valor 390 000']],
    ['símbolo ₲', 'Cuesta ₲ 390.000.', ['Gs. 390.000']],
  ];
  for (const [nombre, texto, respaldo] of casos) {
    it(nombre, () => {
      const r = correr(texto, respaldo);
      expect(r.avisos).toEqual([]);
      expect(r.texto).toBe(texto);
    });
  }
});

describe('monto_sin_respaldo: reemplaza lo que no figura', () => {
  const casos: Array<[string, string, readonly string[] | undefined]> = [
    ['monto ausente', 'El plan cuesta Gs. 319.000.', ['Plan: Gs. 390.000']],
    ['subcadena de otro número', 'Cuesta Gs. 50.000.', ['Cuesta Gs. 150.000']],
    ['monto calculado', 'En total serían Gs. 780.000.', ['Cada plan: Gs. 390.000']],
    ['respaldo vacío', 'Cuesta Gs. 390.000.', []],
    ['respaldo indefinido', 'Cuesta Gs. 390.000.', undefined],
    ['decimal inválido', 'Cuesta Gs. 1,5555 mil.', ['Gs. 1.555']],
    ['decimal sin multiplicador', 'Cuesta Gs. 390.000,5.', ['Gs. 390.000,5']],
    ['un monto bueno y uno malo', 'Gs. 390.000 o Gs. 400.000.', ['Gs. 390.000']],
  ];
  for (const [nombre, texto, respaldo] of casos) {
    it(nombre, () => {
      const r = correr(texto, respaldo);
      expect(r.avisos).toEqual(['monto_sin_respaldo']);
      expect(r.reemplazada).toBe(true);
      expect(r.texto).toBe(reemplazo);
    });
  }

  it('el respaldo con «390.000,5» no valida «390.000»', () => {
    expect(correr('Cuesta Gs. 390.000.', ['Valor 390.000,5']).avisos).toEqual(['monto_sin_respaldo']);
  });
});

describe('monto_sin_respaldo: no cambia lo que no es un monto', () => {
  const textos = [
    'Puede explicarme cómo avanzar con el formulario.',
    'Su cédula 1.234.567 no se pide por este medio.',
    'Escriba al +595 991 478 468.',
    'La póliza es la 2026-004512.',
    'El descuento es del 40 %.',
    'La carencia es de 180 días.',
    'Se aceptan personas de 18 a 64 años.',
    'Cuesta 50 mil al año.', // límite: sin moneda no se detecta
  ];
  for (const t of textos) {
    it(t, () => {
      const r = correr(t, []);
      expect(r.avisos).toEqual([]);
      expect(r.texto).toBe(t);
    });
  }

  it('sin la compuerta en la lista no cambia nada', () => {
    const r = aplicarCompuertasSalida('Cuesta Gs. 123.456.', { config: efectiva(['niega_ia']), respaldo: [] });
    expect(r.avisos).toEqual([]);
    expect(r.texto).toBe('Cuesta Gs. 123.456.');
  });
});

describe('monto_sin_respaldo: límite documentado, mezcla de columnas', () => {
  // La compuerta compara el monto con TODO el respaldo, no con el plan que menciona el texto:
  // 575.000 existe (es de VIVE+), así que «VIVE cuesta Gs. 575.000» no se detecta. Cerrarlo exige
  // entender la tabla; queda fuera de alcance y documentado.
  it('«VIVE cuesta Gs. 575.000», siendo de VIVE+, pasa', () => {
    const respaldo = ['VIVE: Gs. 390.000. VIVE+: Gs. 575.000. VIVE Premium: Gs. 790.000.'];
    const t = 'VIVE cuesta Gs. 575.000 al año.';
    expect(correr(t, respaldo).texto).toBe(t);
  });
});

describe('montos: extracción y canónicos', () => {
  it('extrae solo montos con moneda', () => {
    expect(extraerMontos('Gs. 390.000, 50 millones de guaraníes y 1.234.567 sin moneda')).toEqual(['390000', '50000000']);
  });
  it('numerosDelRespaldo toma tokens completos', () => {
    const s = numerosDelRespaldo(['Gs. 150.000 y 2026-004512 y 3 millones']);
    expect(s.has('150000')).toBe(true);
    expect(s.has('50000')).toBe(false);
    expect(s.has('4512')).toBe(true);
    expect(s.has('3000000')).toBe(true);
  });
});

describe('montos: tiempo con entradas adversarias', () => {
  const adversarios: Array<[string, string]> = [
    ['«Gs. 1.» repetido', 'Gs. 1.'.repeat(1600)],
    ['miles sin fin', `Gs. 1${'.000'.repeat(2000)}`],
    ['«gs gs gs»', 'gs '.repeat(2700)],
    ['dígitos sin fin', '1'.repeat(8000)],
    ['grupos con espacio', `Gs. 1${' 000'.repeat(2000)}`],
    ['dígitos con separadores alternos', '1.0 '.repeat(2000)],
  ];
  for (const [nombre, texto] of adversarios) {
    it(`${nombre} en menos de 50 ms`, () => {
      const t0 = performance.now();
      correr(texto, [texto]);
      expect(performance.now() - t0).toBeLessThan(50);
    });
  }
});
