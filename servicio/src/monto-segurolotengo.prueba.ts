/**
 * COMPUERTA `monto_sin_respaldo` EN LA CONFIGURACIÓN REAL DE SEGUROLOTENGO
 *
 * La compuerta es enumerada: no corre sola, solo si la configuración la lista. Esta prueba
 * lee la configuración REAL (la que se despliega) para que quitarla de `compuertasSalida`, o
 * que un perfil la redefina sin ella, falle aquí y no en producción. El ejemplo de comercio
 * no la lleva a propósito: no tiene manuales de precios que sirvan de respaldo.
 *
 * Qué NO garantiza: los límites de la compuerta (aritmética, montos sin moneda, mezcla de
 * columnas entre planes, manual desactualizado); ver `compuertas/montos.ts`.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  Agente,
  BitacoraEnMemoria,
  cargarConfiguracionDesdeJson,
  IndiceEnMemoria,
  MemoriaEnProceso,
  ProveedorSimulado,
  RegistroHerramientas,
  resolverConfiguracion,
} from '@chatbotrag/nucleo';

const config = cargarConfiguracionDesdeJson(readFileSync(new URL('../../configuraciones/segurolotengo.json', import.meta.url), 'utf8'));
const comercio = cargarConfiguracionDesdeJson(readFileSync(new URL('../../configuraciones/comercio-agendamiento.json', import.meta.url), 'utf8'));

describe('monto_sin_respaldo en la configuración real', () => {
  it('la base y cada uno de los cuatro perfiles la incluyen', () => {
    const perfiles = Object.keys(config.perfiles);
    expect(perfiles.sort()).toEqual(['ACCIDENTES_PERSONALES', 'RESPONSABILIDAD_CIVIL', 'VIDA', 'VIDA_ONCOLOGICO']);
    expect(resolverConfiguracion(config, null).seguridad.compuertasSalida).toContain('monto_sin_respaldo');
    for (const id of perfiles) {
      expect(resolverConfiguracion(config, id).seguridad.compuertasSalida, `perfil ${id}`).toContain('monto_sin_respaldo');
    }
  });

  it('comercio-agendamiento no la incluye', () => {
    expect(resolverConfiguracion(comercio, null).seguridad.compuertasSalida).not.toContain('monto_sin_respaldo');
    for (const id of Object.keys(comercio.perfiles)) {
      expect(resolverConfiguracion(comercio, id).seguridad.compuertasSalida, `perfil ${id}`).not.toContain('monto_sin_respaldo');
    }
  });

  function armar(exigirRespaldo = false) {
    const bitacora = new BitacoraEnMemoria();
    // Con `exigirRespaldo` real y sin corpus cargado, `sin_respaldo` reemplaza la respuesta ANTES
    // de que la compuerta de montos actúe (ver la última prueba). Para aislar la compuerta de
    // montos se apaga solo ese interruptor en una copia de la configuración real.
    const sinExigencia = { ...config, conocimiento: { ...config.conocimiento, exigirRespaldo } };
    const agente = new Agente({
      config: sinExigencia,
      proveedor: new ProveedorSimulado(),
      indice: new IndiceEnMemoria(null),
      memoria: new MemoriaEnProceso(),
      herramientas: new RegistroHerramientas(),
      bitacora,
      reloj: () => new Date('2026-10-25T14:00:00Z'),
    });
    return { agente, bitacora };
  }

  it('de punta a punta: un monto sin respaldo se reemplaza y una pregunta sin monto no cambia', async () => {
    const { agente, bitacora } = armar();
    const r = await agente.responder({ conversacionId: 'conv_00000201', texto: '#simular:monto', canal: 'web' });
    expect(r.avisos).toContain('monto_sin_respaldo');
    expect(r.texto).toBe(`${config.mensajes.fueraDeAlcance} ${config.mensajes.derivacion}`.trim());
    expect(JSON.stringify(bitacora.eventos)).not.toContain('123.456');

    const s = await agente.responder({ conversacionId: 'conv_00000202', texto: '#simular:marca', canal: 'web' });
    expect(s.avisos).not.toContain('monto_sin_respaldo');
  });

  it('orden real con exigirRespaldo activo y sin corpus: gana sin_respaldo y la compuerta de montos no llega a actuar', async () => {
    expect(config.conocimiento.exigirRespaldo).toBe(true);
    const { agente } = armar(true);
    const r = await agente.responder({ conversacionId: 'conv_00000203', texto: '#simular:monto', canal: 'web' });
    expect(r.avisos).toContain('sin_respaldo');
    expect(r.avisos).not.toContain('monto_sin_respaldo');
    expect(r.texto).not.toContain('123.456');
  });
});
