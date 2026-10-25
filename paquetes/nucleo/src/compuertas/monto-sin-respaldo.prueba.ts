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
import { extraerMontos, limpiarParaMontos, numerosDelRespaldo } from './montos.js';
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
    ['monto real seguido de un plazo', 'VIVE: Gs. 390.000 365 días de cobertura', ['Gs. 390.000']],
    ['decimales en cero en la respuesta', 'Cuesta Gs. 390.000,00 y Gs. 1.000.000,00.', ['Gs. 390.000 y Gs. 1.000.000']],
    ['decimales en cero en el respaldo', 'Cuesta Gs. 390.000.', ['Gs. 390.000,00']],
    ['decimal exacto', 'Cuesta Gs. 390.000,50.', ['Gs. 390.000,50']],
    ['año antes de un monto con prefijo', 'Para 2026 Gs. 390.000.', ['Gs. 390.000']],
    ['plan numerado antes de un monto', 'Plan 2 Gs. 575.000.', ['Gs. 575.000']],
    ['dígitos árabe-índicos', 'Cuesta Gs. ٣٩٠.٠٠٠.', ['Gs. 390.000']],
    ['espacio de ancho cero dentro del número', 'Cuesta Gs. 390\u200b.000.', ['Gs. 390.000']],
    ['PAN y monto respaldado (el PAN se redacta antes)', 'Su tarjeta 4111 1111 1111 1111 y Gs. 390.000.', ['Gs. 390.000']],
  ];
  for (const [nombre, texto, respaldo] of casos) {
    it(nombre, () => {
      const r = correr(texto, respaldo);
      expect(r.avisos.filter((a) => a === 'monto_sin_respaldo')).toEqual([]);
      if (!nombre.startsWith('PAN')) {
        expect(r.avisos).toEqual([]);
        expect(r.texto).toBe(texto);
      } else {
        expect(r.avisos).toEqual(['dato_tarjeta_codigo']);
        expect(r.texto).toContain('390.000');
        expect(r.texto).toContain('(dato eliminado)');
      }
    });
  }
});

describe('monto_sin_respaldo: marcadores que antes evadían, ahora se comparan', () => {
  const marcadores = ['G. 390.000', 'G 390.000', 'Gs:390.000', 'Gs: 390.000', 'Gs-390.000', 'Gs.(390.000)', 'Gs . 390.000', 'guaraníes 390.000', 'guaraníes: 390.000', 'PYG 390.000', 'G$ 390.000', '390.000 PYG', '390.000 Gs', '₲390.000'];
  for (const m of marcadores) {
    it(`«${m}» sin respaldo se reemplaza y con respaldo pasa`, () => {
      expect(correr(`Cuesta ${m}.`, ['Gs. 1.000']).avisos).toEqual(['monto_sin_respaldo']);
      expect(correr(`Cuesta ${m}.`, ['Gs. 390.000']).avisos).toEqual([]);
    });
  }
  it('un número con miles de puntos sin marcador también debe figurar en el respaldo', () => {
    expect(correr('El valor es 780.000 al año.', ['Gs. 390.000']).avisos).toEqual(['monto_sin_respaldo']);
    expect(correr('El valor es 390.000 al año.', ['Gs. 390.000']).avisos).toEqual([]);
  });
  it('una cédula con puntos cuenta como monto (la bloquea la entrada, no esta compuerta)', () => {
    expect(correr('Su cédula 1.234.567.', []).avisos).toEqual(['monto_sin_respaldo']);
  });
});

describe('monto_sin_respaldo: reemplaza lo que no figura', () => {
  const casos: Array<[string, string, readonly string[] | undefined]> = [
    ['monto ausente', 'El plan cuesta Gs. 319.000.', ['Plan: Gs. 390.000']],
    ['subcadena de otro número', 'Cuesta Gs. 50.000.', ['Cuesta Gs. 150.000']],
    ['monto calculado', 'En total serían Gs. 780.000.', ['Cada plan: Gs. 390.000']],
    ['respaldo vacío', 'Cuesta Gs. 390.000.', []],
    ['respaldo indefinido', 'Cuesta Gs. 390.000.', undefined],
    ['decimal inválido', 'Cuesta Gs. 1,5555 mil.', ['Gs. 1.555']],
    ['decimal distinto del del respaldo', 'Cuesta Gs. 390.000,50.', ['Gs. 390.000']],
    ['decimal con otro valor', 'Cuesta Gs. 390.000,50.', ['Gs. 390.000,5']],
    ['bloque mal formado «1.5 millones»', 'Cuesta Gs. 1.5 millones.', ['Gs. 1', 'dato 1 000']],
    ['bloque mal formado «2.5 millones»', 'Cuesta Gs. 2.5 millones.', ['Gs. 2 y 2000']],
    ['bloque mal formado «390.00»', 'Cuesta Gs. 390.00.', ['Gs. 390 y 390000']],
    ['bloque mal formado «1.000.0000»', 'Cuesta Gs. 1.000.0000.', ['Gs. 1000 y 1000']],
    ['marcador con homóglifo cirílico no cuenta, pero el número con puntos sí', 'Cuesta Gѕ. 390.000.', ['Gs. 1.000']],
    ['un plazo no respalda un monto', 'Cuesta Gs. 100.', ['plazo de 100 días']],
    ['la cifra de un teléfono no respalda un monto', 'Cuesta Gs. 595.', ['Escriba al +595 991 478 468']],
    ['PAN redactado y monto sin respaldo', 'Su tarjeta 4111 1111 1111 1111 y Gs. 123.456.', ['Gs. 390.000']],
    ['un monto bueno y uno malo', 'Gs. 390.000 o Gs. 400.000.', ['Gs. 390.000']],
  ];
  for (const [nombre, texto, respaldo] of casos) {
    it(nombre, () => {
      const r = correr(texto, respaldo);
      expect(r.avisos.filter((a) => a === 'monto_sin_respaldo')).toEqual(['monto_sin_respaldo']);
      expect(r.reemplazada).toBe(true);
      expect(r.texto).toBe(reemplazo);
    });
  }

  it('el texto de derivación de la configuración no se toma por monto', () => {
    expect(extraerMontos(config.mensajes.derivacion)).toEqual([]);
  });

  it('el respaldo con «390.000,5» no valida «390.000»', () => {
    expect(correr('Cuesta Gs. 390.000.', ['Valor 390.000,5']).avisos).toEqual(['monto_sin_respaldo']);
  });
});

describe('monto_sin_respaldo: no cambia lo que no es un monto', () => {
  const textos = [
    'Puede explicarme cómo avanzar con el formulario.',
    'Escriba al +595 991 478 468.',
    'Puede escribir al WhatsApp +595 991 478 468 o acercarse a Avda. Aviadores del Chaco 2351.',
    'La póliza es la 2026-004512.',
    'El descuento es del 40 %.',
    'La carencia es de 180 días.',
    'Se aceptan personas de 18 a 64 años.',
    'Cuesta 50 mil al año.', // límite: sin moneda no se detecta
    'Cuesta 390 mil al año.', // ídem
    'Cuesta 390000 pesos.', // sin puntos ni marcador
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
  it('extrae montos con moneda y números con miles de puntos', () => {
    expect(extraerMontos('Gs. 390.000, 50 millones de guaraníes y 1.234.567 sin moneda')).toEqual(['390000', '50000000', '1234567']);
  });
  it('un solo separador por número', () => {
    expect(extraerMontos('Gs. 50.000 180 días')).toEqual(['50000']);
    expect(extraerMontos('Gs. 50 000 y Gs. 7')).toEqual(['50000', '7']);
  });
  it('un bloque ilegible junto a un marcador es inválido, y sin marcador se ignora', () => {
    expect(extraerMontos('Gs. 1.5 millones')).toEqual(['invalido']);
    expect(extraerMontos('versión 1.5')).toEqual([]);
  });
  it('numerosDelRespaldo toma tokens completos de 4 o más dígitos o con moneda', () => {
    const s = numerosDelRespaldo(['Gs. 150.000 y 2026-004512 y 3 millones y 100 días y Gs. 7']);
    expect(s.has('150000')).toBe(true);
    expect(s.has('50000')).toBe(false);
    expect(s.has('4512')).toBe(true);
    expect(s.has('3000000')).toBe(true);
    expect(s.has('100')).toBe(false);
    expect(s.has('7')).toBe(true);
  });
  it('limpiarParaMontos quita caracteres de formato y lleva los dígitos a ASCII', () => {
    expect(limpiarParaMontos('3\u200b9\u00ad0')).toBe('390');
    expect(limpiarParaMontos('٠١٢٣٤٥٦٧٨٩ ۰۱۲ ०१२ ９')).toBe('0123456789 012 012 9');
    expect(limpiarParaMontos('abc 12')).toBe('abc 12');
  });
});

describe('montos: tiempo con entradas adversarias (lineal)', () => {
  const patrones: Array<[string, (n: number) => string]> = [
    ['«Gs. 1.» repetido', (n) => 'Gs. 1.'.repeat(n)],
    ['miles sin fin', (n) => `Gs. 1${'.000'.repeat(n)}`],
    ['«gs gs gs»', (n) => 'gs '.repeat(n)],
    ['dígitos sin fin', (n) => '1'.repeat(n)],
    ['grupos con espacio con moneda', (n) => `Gs. 1${' 000'.repeat(n)}`],
    ['«123 » repetido sin moneda', (n) => '123 '.repeat(n)],
    ['«1.000 » repetido', (n) => '1.000 '.repeat(n)],
    ['dígitos con separadores alternos', (n) => '1.0 '.repeat(n)],
    ['«1.000 gs » repetido', (n) => '1.000 gs '.repeat(n)],
  ];
  for (const [nombre, f] of patrones) {
    for (const kb of [8, 32, 64]) {
      it(`${nombre}, ${kb} KB`, () => {
        const texto = f(Math.ceil((kb * 1024) / f(1).length));
        const t0 = performance.now();
        correr(texto, [texto]);
        expect(performance.now() - t0).toBeLessThan(kb === 64 ? 200 : 100);
      });
    }
  }
});
