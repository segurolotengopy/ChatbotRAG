/**
 * PRUEBAS DE LA COMPUERTA `monto_sin_respaldo` DENTRO DEL ORQUESTADOR
 *
 * Lo que se protege: el respaldo que ve la compuerta es exactamente lo que se inyectó en el
 * prompt de ese turno (aquí, el manual de la pantalla); un monto que no figura se reemplaza
 * por `fueraDeAlcance` + derivación, y la bitácora registra el aviso sin el texto ni la cifra.
 *
 * Qué NO garantiza: los límites de la compuerta (aritmética, montos sin moneda, mezcla de
 * columnas); ver `compuertas/montos.ts`.
 */
import { describe, expect, it } from 'vitest';
import { BitacoraEnMemoria } from '../bitacora/bitacora-consola.js';
import { validarConfiguracion } from '../configuracion/cargar.js';
import { cargarCorpus } from '../conocimiento/cargar-corpus.js';
import { IndiceEnMemoria } from '../conocimiento/indice-memoria.js';
import { RegistroHerramientas } from '../herramientas/registro.js';
import { MemoriaEnProceso } from '../memoria/memoria-en-proceso.js';
import { ProveedorSimulado } from '../proveedores/simulado.js';
import { CONFIG_PRUEBA } from '../pruebas/configuracion-prueba.js';
import { Agente } from './agente.js';

const CORPUS: Record<string, string> = {
  'plan.md': '# Elija su plan\n\nEn esta pantalla aparece la suma asegurada de Gs. 50.000.000 y el botón Continuar.',
  'sin-monto.md': '# Elija su plan\n\nEn esta pantalla aparece el botón Continuar y las tarjetas de plan.',
  'general.md': '# Mensualidad\n\nLa mensualidad del plan básico es de Gs. 75.000 por mes.',
};

function configuracion(compuertas: string[], extra: Record<string, unknown> = {}, manual = 'plan.md') {
  return validarConfiguracion({
    ...CONFIG_PRUEBA,
    perfiles: {},
    seguridad: { ...CONFIG_PRUEBA.seguridad, compuertasSalida: compuertas },
    conocimiento: {
      modo: 'rag',
      topK: 3,
      umbral: 0.3,
      exigirRespaldo: false,
      fuentes: [
        { id: 'manual-plan', titulo: 'Manual plan', version: 'v1', ruta: manual },
        { id: 'general', titulo: 'Mensualidad', version: 'v1', ruta: 'general.md' },
      ],
      paginas: [{ id: 'plan', fuenteId: 'manual-plan' }],
      ...extra,
    },
  });
}

async function armar(compuertas: string[], extra: Record<string, unknown> = {}, manual = 'plan.md') {
  const config = configuracion(compuertas, extra, manual);
  const indice = new IndiceEnMemoria(null);
  const bitacora = new BitacoraEnMemoria();
  await cargarCorpus(config, { leer: async (ruta) => CORPUS[ruta] ?? '' }, indice, bitacora);
  const agente = new Agente({ config, proveedor: new ProveedorSimulado(), indice, memoria: new MemoriaEnProceso(), herramientas: new RegistroHerramientas(), bitacora, reloj: () => new Date('2026-10-25T14:00:00Z') });
  return { agente, bitacora, config };
}

let contador = 0;
const idConv = () => `conv_monto_${String(++contador).padStart(4, '0')}`;

describe('monto_sin_respaldo en el orquestador', () => {
  it('un monto que figura en el manual inyectado pasa sin aviso', async () => {
    const { agente } = await armar(['monto_sin_respaldo']);
    const r = await agente.responder({ conversacionId: idConv(), texto: '#simular:monto_respaldado en esta pantalla', pagina: 'plan', canal: 'web' });
    expect(r.texto).toContain('50.000.000');
    expect(r.avisos).not.toContain('monto_sin_respaldo');
  });

  it('un monto ausente del respaldo se reemplaza, deriva y no queda en la bitácora', async () => {
    const { agente, bitacora, config } = await armar(['monto_sin_respaldo']);
    const r = await agente.responder({ conversacionId: idConv(), texto: '#simular:monto en esta pantalla', pagina: 'plan', canal: 'web' });
    expect(r.texto).toBe(`${config.mensajes.fueraDeAlcance} ${config.mensajes.derivacion}`.trim());
    expect(r.avisos).toContain('monto_sin_respaldo');
    expect(r.derivacion?.motivo).toBe('compuerta:monto_sin_respaldo');
    const bitacoraTexto = JSON.stringify(bitacora.eventos);
    expect(bitacoraTexto).not.toContain('123.456');
    expect(bitacoraTexto).not.toContain('123');
  });

  it('un monto presente solo en el fragmento de búsqueda (no en el de página) pasa', async () => {
    const { agente } = await armar(['monto_sin_respaldo'], {}, 'sin-monto.md');
    const r = await agente.responder({ conversacionId: idConv(), texto: '#simular:monto_respaldado mensualidad plan', pagina: 'plan', canal: 'web' });
    expect(r.respaldo.map((x) => x.origen)).toEqual(['pagina', 'busqueda']);
    expect(r.texto).toContain('75.000');
    expect(r.avisos).not.toContain('monto_sin_respaldo');
  });

  it('con modo solo_prompt todo monto se reemplaza, aunque el corpus lo tenga', async () => {
    const { agente } = await armar(['monto_sin_respaldo'], { modo: 'solo_prompt', paginas: [] });
    const r = await agente.responder({ conversacionId: idConv(), texto: '#simular:monto', canal: 'web' });
    expect(r.avisos).toContain('monto_sin_respaldo');
    expect(r.derivacion?.motivo).toBe('compuerta:monto_sin_respaldo');
  });

  it('sin la compuerta configurada, el texto queda igual', async () => {
    const { agente } = await armar(['niega_ia']);
    const r = await agente.responder({ conversacionId: idConv(), texto: '#simular:monto en esta pantalla', pagina: 'plan', canal: 'web' });
    expect(r.texto).toBe('El plan cuesta Gs. 123.456 al año.');
    expect(r.avisos).not.toContain('monto_sin_respaldo');
  });
});
