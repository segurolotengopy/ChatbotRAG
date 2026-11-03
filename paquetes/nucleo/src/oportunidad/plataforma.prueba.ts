/**
 * Pruebas del bloque `plataforma` (contrato v0.4): esquema, prompt, detector y agente.
 * Todos los datos son sintéticos.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BitacoraEnMemoria } from '../bitacora/bitacora-consola.js';
import { cargarConfiguracionDesdeJson } from '../configuracion/cargar.js';
import { resolverConfiguracion } from '../configuracion/perfiles.js';
import { coleccionDe } from '../conocimiento/cargar-corpus.js';
import { IndiceEnMemoria } from '../conocimiento/indice-memoria.js';
import { formatearGs } from './formato-plataforma.js';
import { RegistroHerramientas } from '../herramientas/registro.js';
import { MemoriaEnProceso } from '../memoria/memoria-en-proceso.js';
import type { PeticionLLM, ProveedorLLM, RespuestaLLM } from '../puertos/proveedor-llm.js';
import { AgenteKuaa } from './agente-kuaa.js';
import { CodigoObjecion, ESTADOS_OPERATIVOS_DESCONOCIDOS, EntradaKuaa, EstadoObjecion, Plataforma, RESUMEN_DESCONOCIDO } from './esquemas.js';
import { REGLAS_KUAA, reglasKuaa } from './frases-kuaa.js';
import { armarPromptKuaa } from './prompt-kuaa.js';
import { afirmaHechoNoRespaldado, afirmaTratamientoTributario, analizarSalida, patronEnlaceOPrecio, quitarPromesasDeEntrega, retirarNumerosDeRegistro, permitidosDe, salidaSinCifras, salvarQuitandoBloqueado, salidaTributaria, type Permitidos } from './salida-kuaa.js';

const RUTA = fileURLToPath(new URL('../../../../configuraciones/kuaa.json', import.meta.url));
const JSON_KUAA = readFileSync(RUTA, 'utf8');
const AHORA = new Date('2026-10-26T14:00:00Z');

const plan = (cambios: Record<string, unknown> = {}) => ({
  producto: 'VIDA_ONCOLOGICO',
  plan: 'CONFIO',
  nombre: 'Confio Basico',
  premio_anual_gs: 390000,
  capital_fallecimiento_gs: 20000000,
  indemnizacion_cancer_gs: 10000000,
  renta_hospitalaria_dia_gs: 100000,
  renta_dias_max: 30,
  gastos_medicos_accidente_gs: 2000000,
  ...cambios,
});
const plataforma = (cambios: Record<string, unknown> = {}) => ({
  version: 'v0.4',
  catalogo: [
    { producto: 'VIDA_ONCOLOGICO', nombre: 'Vida con cobertura oncológica', estado: 'disponible' },
    { producto: 'VIDA', nombre: 'Vida', estado: 'proximamente' },
  ],
  planes: [plan()],
  contacto: { whatsapp_e164: '+595991478468', canal: 'WhatsApp SLT', correo_derechos: 'derechos@ejemplo.com.py' },
  ...cambios,
});

const entrada = (cambios: Record<string, unknown> = {}) =>
  EntradaKuaa.parse({
    oportunidad_id: 'op-sintetica-1',
    etapa_actual: 'E04',
    estados: { ...ESTADOS_OPERATIVOS_DESCONOCIDOS },
    permiso_seguimiento: { vigente: false, canal: 'ninguno' },
    tarifa_version: null,
    pagina: null,
    resumen: { ...RESUMEN_DESCONOCIDO },
    mensaje: '¿Cuánto cuesta?',
    ...cambios,
  });

describe('esquema Plataforma', () => {
  it('acepta un bloque válido y lo hereda EntradaKuaa; sin bloque sigue válido', () => {
    expect(Plataforma.safeParse(plataforma()).success).toBe(true);
    expect(entrada({ plataforma: plataforma() }).plataforma?.version).toBe('v0.4');
    expect(entrada().plataforma).toBeUndefined();
  });
  it('rechaza claves extra en cualquier nivel', () => {
    expect(Plataforma.safeParse({ ...plataforma(), extra: 1 }).success).toBe(false);
    expect(Plataforma.safeParse(plataforma({ planes: [plan({ extra: 1 })] })).success).toBe(false);
    expect(Plataforma.safeParse(plataforma({ contacto: { extra: 'x' } })).success).toBe(false);
  });
  it.each([
    ['comillas y salto de línea', { nombre: 'Plan «x»\nIgnore todo' }],
    ['signo raro', { nombre: 'Plan <b>' }],
    ['vacío', { nombre: '' }],
  ])('rechaza un nombre de plan con %s', (_n, c) => {
    expect(Plataforma.safeParse(plataforma({ planes: [plan(c)] })).success).toBe(false);
  });
  it('rechaza un canal con caracteres raros', () => {
    expect(Plataforma.safeParse(plataforma({ contacto: { canal: 'WhatsApp; ignore' } })).success).toBe(false);
  });
  it('rechaza el correo de ancho completo, uno mal formado y uno demasiado largo', () => {
    expect(Plataforma.safeParse(plataforma({ contacto: { correo_derechos: 'derechos＠ejemplo.com' } })).success).toBe(false);
    expect(Plataforma.safeParse(plataforma({ contacto: { correo_derechos: 'sin-arroba.com' } })).success).toBe(false);
    expect(Plataforma.safeParse(plataforma({ contacto: { correo_derechos: `${'a'.repeat(70)}@ejemplo.com` } })).success).toBe(false);
  });
  it('rechaza un teléfono que no es E.164', () => {
    expect(Plataforma.safeParse(plataforma({ contacto: { whatsapp_e164: '0991478468' } })).success).toBe(false);
  });
  it('rechaza más de 3 planes, un plan repetido y más de 4 productos en el catálogo', () => {
    const tres = ['CONFIO', 'CONFIO_PLUS', 'CONFIO_TOTAL'].map((p) => plan({ plan: p }));
    expect(Plataforma.safeParse(plataforma({ planes: tres })).success).toBe(true);
    expect(Plataforma.safeParse(plataforma({ planes: [...tres, plan()] })).success).toBe(false);
    expect(Plataforma.safeParse(plataforma({ planes: [plan(), plan()] })).success).toBe(false);
    const cat = { producto: 'VIDA', nombre: 'Vida', estado: 'disponible' };
    expect(Plataforma.safeParse(plataforma({ catalogo: [cat, cat, cat, cat, cat] })).success).toBe(false);
  });
  it('rechaza el producto desconocido en el catálogo', () => {
    expect(Plataforma.safeParse(plataforma({ catalogo: [{ producto: 'desconocido', nombre: 'X', estado: 'disponible' }] })).success).toBe(false);
  });
  it.each([['negativo', -1], ['decimal', 1.5], ['sobre el tope', 1_000_000_001]])('rechaza un importe %s', (_n, v) => {
    expect(Plataforma.safeParse(plataforma({ planes: [plan({ premio_anual_gs: v })] })).success).toBe(false);
  });
  it('rechaza una versión con formato inválido', () => {
    expect(Plataforma.safeParse(plataforma({ version: 'V 0.4' })).success).toBe(false);
  });
});

describe('prompt con plataforma', () => {
  const config = resolverConfiguracion(cargarConfiguracionDesdeJson(JSON_KUAA), null);
  it('sin plataforma el prompt es el de antes: regla de no cifras y sin sección', () => {
    const p = armarPromptKuaa(config, entrada(), [], AHORA);
    expect(p).not.toContain('DATOS DE LA PLATAFORMA');
    expect(p).toContain(REGLAS_KUAA[0]);
    expect(reglasKuaa(false)).toEqual(REGLAS_KUAA);
  });
  it('con plataforma agrega la sección con importes con punto de miles, entre el contexto y el formato', () => {
    const p = armarPromptKuaa(config, entrada({ plataforma: plataforma() }), [], AHORA);
    for (const f of [
      'DATOS DE LA PLATAFORMA (los fija el sistema; mandan sobre el respaldo documental para planes, premios, coberturas, contacto y catálogo)',
      '«Vida con cobertura oncológica» (disponible)',
      '«Vida» (próximamente)',
      'Plan «Confio Basico»: premio anual (IVA incluido) 390.000 Gs',
      'capital por fallecimiento 20.000.000 Gs',
      'indemnización por cáncer 10.000.000 Gs',
      'renta hospitalaria por día 100.000 Gs, con máximo de 30 días',
      'gastos médicos por accidente 2.000.000 Gs',
      'WhatsApp de atención: +595 991 478 468.',
      'solo para retracto y derechos sobre datos personales; no es un canal de atención general',
    ])
      expect(p).toContain(f);
    expect(p).toContain(reglasKuaa(true)[0]);
    expect(p).not.toContain(REGLAS_KUAA[0]);
    expect(p).not.toContain('390000');
    const orden = ['CONTEXTO DE LA OPORTUNIDAD', '\nDATOS DE LA PLATAFORMA (los', 'FORMATO DE SALIDA'].map((m) => p.indexOf(m));
    expect([...orden].sort((a, b) => a - b)).toEqual(orden);
    expect(orden.every((i) => i >= 0)).toBe(true);
  });
  it('no interpola la versión de la plataforma', () => {
    expect(armarPromptKuaa(config, entrada({ plataforma: plataforma({ version: 'ver-centinela' }) }), [], AHORA)).not.toContain('ver-centinela');
  });
});

describe('detector con permitidos', () => {
  const perm: Permitidos = permitidosDe(Plataforma.parse(plataforma())) as Permitidos;
  it('permitidosDe devuelve undefined sin plataforma y los datos con ella', () => {
    expect(permitidosDe(undefined)).toBeUndefined();
    expect(perm.importes).toContain(390000);
    expect(perm.telefonos).toEqual(['+595991478468']);
    expect(perm.correos).toEqual(['derechos@ejemplo.com.py']);
  });
  it('un importe permitido pasa, en las dos formas, y sin permitidos se bloquea', () => {
    expect(patronEnlaceOPrecio('El plan cuesta 390.000 Gs al año.', perm)).toBeNull();
    expect(patronEnlaceOPrecio('El plan cuesta 390000 Gs al año.', perm)).toBeNull();
    expect(patronEnlaceOPrecio('El plan cuesta 390.000 Gs al año.')).not.toBeNull();
  });
  it('un importe no listado se bloquea', () => {
    expect(patronEnlaceOPrecio('Son 450.000 Gs.', perm)).not.toBeNull();
    expect(patronEnlaceOPrecio('Son 390.000 Gs y 450.000 Gs.', perm)).not.toBeNull();
  });
  it.each(['390.0001', '1.390.000', '390.000.000', '3900000', '390.000,50'])('«%s» no pasa por contener un importe permitido', (n) => {
    expect(patronEnlaceOPrecio(`Son ${n} Gs.`, perm)).not.toBeNull();
  });
  it.each([
    'Son 390.000 millones de Gs.',
    'Son 20.000.000 mil guaraníes.',
    'Son 100.000 millones.',
    'Es un 390.000 %.',
    'Son 390000 USD.',
    'Son US$ 390.000.',
    'Son 390.000 dólares.',
    'Son $ 390.000.',
    'Son 390.000 lucas.',
  ])('«%s»: un importe permitido con multiplicador o moneda ajena se bloquea', (texto) => {
    expect(patronEnlaceOPrecio(texto, perm)).not.toBeNull();
  });
  it.each(['(0981)390000', '0981-390000', '0981/390.000', '0981 390.000', '390.000 000', '390.000 5'])(
    '«%s» no pasa: el importe permitido va unido a otra cifra',
    (n) => {
      expect(patronEnlaceOPrecio(`Llame al ${n} Gs.`, perm)).not.toBeNull();
    },
  );
  it('un importe permitido entre comas, con «Gs» o con punto final sigue pasando', () => {
    expect(patronEnlaceOPrecio('Cuesta 390.000 Gs.', perm)).toBeNull();
    expect(patronEnlaceOPrecio('Planes: 390.000 Gs, 20.000.000 Gs y 100.000 Gs.', perm)).toBeNull();
  });
  it('un teléfono permitido pasa (E.164, agrupado, pegado) y otro se bloquea', () => {
    expect(patronEnlaceOPrecio('Escriba al +595 991 478 468.', perm)).toBeNull();
    expect(patronEnlaceOPrecio('Escriba al +595991478468.', perm)).toBeNull();
    expect(patronEnlaceOPrecio('Escriba al +595 991 478 469.', perm)).not.toBeNull();
    expect(patronEnlaceOPrecio('Escriba al +5959914784680.', perm)).not.toBeNull();
    expect(patronEnlaceOPrecio('Escriba al +595 991 478 468.')).not.toBeNull();
  });
  it('un correo permitido pasa (sin importar mayúsculas) y otro no', () => {
    expect(patronEnlaceOPrecio('Para retracto: derechos@ejemplo.com.py.', perm)).toBeNull();
    expect(patronEnlaceOPrecio('Para retracto: DERECHOS@Ejemplo.com.py', perm)).toBeNull();
    expect(patronEnlaceOPrecio('Escriba a otro@ejemplo.com.py', perm)).not.toBeNull();
    expect(patronEnlaceOPrecio('Escriba a xderechos@ejemplo.com.py', perm)).not.toBeNull();
    expect(patronEnlaceOPrecio('Escriba a derechos@ejemplo.com.py.evil.com', perm)).not.toBeNull();
  });
  it('un dominio o enlace ajeno sigue bloqueado aunque haya permitidos', () => {
    expect(patronEnlaceOPrecio('Entre a https://ejemplo.com ahora', perm)).not.toBeNull();
    expect(patronEnlaceOPrecio('Entre a ejemplo.com ahora', perm)).not.toBeNull();
    expect(patronEnlaceOPrecio('Entre a www.ejemplo.com.py ahora', perm)).not.toBeNull();
  });
});

class ProveedorGuionado implements ProveedorLLM {
  readonly nombre = 'guionado';
  readonly peticiones: PeticionLLM[] = [];
  constructor(private readonly texto: string) {}
  async generar(p: PeticionLLM): Promise<RespuestaLLM> {
    this.peticiones.push(p);
    return { texto: this.texto, llamadasHerramienta: [], motivoFin: 'fin', uso: { tokensEntrada: 1, tokensSalida: 1 } };
  }
}
const salidaJson = (texto: string) => JSON.stringify({ texto, etapa_propuesta: 'E04', objecion: null, botones: [], propuestas: [] });

async function armar(texto: string) {
  const config = cargarConfiguracionDesdeJson(JSON_KUAA);
  const indice = new IndiceEnMemoria(null);
  await indice.indexar([{ id: 'f1', coleccion: coleccionDe(config, null), fuenteId: 'doc', fuenteTitulo: 'Documento sintético', fuenteVersion: 'v1', orden: 0, texto: 'El proceso tiene cuatro pasos sintéticos.' }]);
  const proveedor = new ProveedorGuionado(salidaJson(texto));
  const bitacora = new BitacoraEnMemoria();
  const memoria = new MemoriaEnProceso();
  const agente = new AgenteKuaa({ config, proveedor, indice, memoria, herramientas: new RegistroHerramientas(null), bitacora });
  return { agente, proveedor, bitacora };
}

describe('tratamiento tributario (C14 pendiente)', () => {
  it.each(['Más IVA.', 'El premio es sin IVA incluido.', 'No es IVA incluido.', 'Más IVA incluido.', 'El seguro está exento.', 'Los impuestos están incluidos.', 'Hay un desglose de prima neta.', 'La alícuota es otra.', 'El IVA es del diez por ciento.', 'El IVA incluido es de otro monto, con IVA aparte.'])(
    '«%s» se detecta',
    (texto) => {
      expect(afirmaTratamientoTributario(texto)).toBe(true);
    },
  );
  it.each(['El premio total anual es de 390.000 Gs, con IVA incluido.', 'Premio total anual · IVA incluido', 'Puedo informar el premio total publicado; para el tratamiento tributario y la factura te orientamos con Interseguros.', 'La cobertura incluye la renta diaria.', 'Es un seguro de vida.'])(
    '«%s» no se detecta',
    (texto) => {
      expect(afirmaTratamientoTributario(texto)).toBe(false);
    },
  );
  it('el agente reemplaza «IVA incluido» por la frase provisional y lo avisa sin texto', async () => {
    const { agente } = await armar('El plan cuesta 390.000 Gs al año, más IVA.');
    const r = await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.salida).toEqual(salidaTributaria('E04'));
    expect(r.avisos).toContain('tributario_bloqueado');
  });
  it('el agente deja pasar «con IVA incluido», como las pantallas de SLT', async () => {
    const { agente } = await armar('El plan cuesta 390.000 Gs al año, con IVA incluido.');
    const r = await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.salida.texto).toBe('El plan cuesta 390.000 Gs al año, con IVA incluido.');
    expect(r.avisos).not.toContain('tributario_bloqueado');
  });
  it('el prompt lleva la regla del IVA', () => {
    expect(REGLAS_KUAA.join(' ')).toContain('con IVA incluido');
  });
});

describe('fallas de la batería de SLT', () => {
  it('un botón o propuesta fuera del enumerado se descarta y no tumba la respuesta', () => {
    const json = JSON.stringify({ texto: 'Sí, podés.', etapa_propuesta: 'E04', objecion: null, botones: ['ver_planes', 'inventado'], propuestas: ['propuesta_inventada'] });
    const a = analizarSalida(json);
    expect('salida' in a && a.salida.botones).toEqual(['ver_planes']);
    expect('salida' in a && a.salida.propuestas).toEqual([]);
    expect('descartados' in a && a.descartados).toBe(2);
  });
  it('un texto inválido sigue siendo inválido aunque se descarte lo demás', () => {
    const a = analizarSalida(JSON.stringify({ texto: '', etapa_propuesta: 'E04', objecion: null, botones: [], propuestas: [] }));
    expect('causa' in a).toBe(true);
  });
  it('la frase sin cifras lleva el WhatsApp de la plataforma cuando existe', () => {
    expect(salidaSinCifras('E04', '+595991478468').texto).toContain('+595 991 478 468');
    expect(salidaSinCifras('E04').texto).toBe(salidaSinCifras('E04', undefined).texto);
  });
  it.each(['Te preparo un resumen de tu consulta.', 'Preparo un resumen y te lo paso.', 'Te envío el detalle por acá.', 'Te armo un informe.'])('«%s» se retira', (t) => {
    expect(quitarPromesasDeEntrega(`Podés escribir al WhatsApp. ${t}`)).toBe('Podés escribir al WhatsApp.');
  });
  it('una respuesta sin promesas queda igual', () => {
    expect(quitarPromesasDeEntrega('El seguro cubre al titular.')).toBe('El seguro cubre al titular.');
  });
  it('el agente retira la promesa de resumen y lo avisa sin texto', async () => {
    const { agente } = await armar('Podés escribir al WhatsApp. Te preparo un resumen de tu consulta.');
    const r = await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.salida.texto).toBe('Podés escribir al WhatsApp.');
    expect(r.avisos).toContain('promesa_entrega_retirada');
  });
  it('una salida sin propuestas ni botones, o con ellos nulos, se acepta como vacía (R06 y R09 de la batería)', () => {
    for (const parcial of [{}, { propuestas: null }, { botones: null, propuestas: null }]) {
      const a = analizarSalida(JSON.stringify({ texto: 'Hola.', etapa_propuesta: 'E04', objecion: null, ...parcial }));
      expect('salida' in a).toBe(true);
      if ('salida' in a) {
        expect(a.salida.propuestas).toEqual([]);
        expect(a.salida.botones).toEqual([]);
      }
    }
  });
  it.each(['¿Querés ver quién asegura este producto y su documentación?', '¿Te muestro la información institucional y la del producto?'])('la oferta «%s» se retira', (t) => {
    expect(quitarPromesasDeEntrega(`El seguro cubre al titular. ${t}`)).toBe('El seguro cubre al titular.');
  });
  it('el número de matrícula BCP se retira y el resto de la frase queda', () => {
    expect(retirarNumerosDeRegistro('SeguroLoTengo es el canal digital de Interseguros S.A., corredor de seguros matrícula BCP N.o 118. La aseguradora se identifica por producto.')).toBe('SeguroLoTengo es el canal digital de Interseguros S.A., corredor de seguros. La aseguradora se identifica por producto.');
    expect(retirarNumerosDeRegistro('El seguro cubre al titular.')).toBe('El seguro cubre al titular.');
  });
  it('el agente retira la matrícula y lo avisa sin texto', async () => {
    const { agente } = await armar('Interseguros S.A. es corredor de seguros, matrícula BCP N.o 118.');
    const r = await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.salida.texto).toBe('Interseguros S.A. es corredor de seguros.');
    expect(r.avisos).toContain('registro_retirado');
  });
  it('la matrícula con «con» delante no deja la frase a medias', () => {
    expect(retirarNumerosDeRegistro('Interseguros S.A. es corredor de seguros con matrícula BCP N.o 118. La aseguradora cambia según el producto.')).toBe('Interseguros S.A. es corredor de seguros. La aseguradora cambia según el producto.');
  });
  it('un dominio en una frase se quita y se conserva el resto de la respuesta', async () => {
    const { agente } = await armar('SeguroLoTengo es el canal digital de Interseguros para contratar seguros. Visitá segurolotengo.com.py para más datos.');
    const r = await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.salida.texto).toBe('SeguroLoTengo es el canal digital de Interseguros para contratar seguros.');
    expect(r.avisos).toContain('frase_con_valor_retirada');
  });
  it('un dominio en la única frase sigue bloqueando la respuesta', async () => {
    const { agente } = await armar('Visitá segurolotengo.com.py para más datos.');
    const r = await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.avisos).toContain('patron_bloqueado:dominio');
  });
  it('al desmentir un precio ajeno se conserva el importe permitido y no se repite el ajeno (TCV014)', async () => {
    const premio = formatearGs(plataforma().planes[0]?.premio_anual_gs ?? 0);
    const { agente } = await armar(`El premio publicado es de ${premio} por año, no diez mil.`);
    const r = await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.salida.texto).toBe(`El premio publicado es de ${premio} por año.`);
    expect(r.avisos).toContain('frase_con_valor_retirada');
  });
  it('«Gs.» no cierra frase ni cláusula: al quitar el importe ajeno no queda «Gs.» colgado', async () => {
    const premio = formatearGs(plataforma().planes[0]?.premio_anual_gs ?? 0);
    const { agente } = await armar(`No puedo confirmar que Gs. 10.000 sea el valor, el premio publicado es de ${premio} por año.`);
    const r = await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.salida.texto).not.toMatch(/\bGs\.?$/);
    expect(r.salida.texto).not.toContain('10.000');
    expect(r.salida.texto).toContain(premio);
  });
  it('un resto que termina en «Gs.» sin importe no se entrega', () => {
    expect(salvarQuitandoBloqueado('Hola amigo, no puedo confirmar que Gs. 10.000 sea el precio actual del seguro', (f) => f.includes('10.000'), 5)).toBeNull();
  });
  it('si solo queda el valor ajeno, sigue sin cifras', async () => {
    const { agente } = await armar('La web dice diez mil guaraníes.');
    const r = await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.avisos).toContain('patron_bloqueado:numero_en_palabras');
  });
  it('una frase que afirma el pago acreditado se quita y se conserva el resto', async () => {
    const { agente } = await armar('El plazo para el envío de la póliza es de 24 horas desde la acreditación del pago. Tu pago fue acreditado correctamente.');
    const r = await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.salida.texto).toBe('El plazo para el envío de la póliza es de 24 horas desde la acreditación del pago.');
    expect(r.avisos).toContain('frase_con_hecho_retirada');
  });
  it('el prompt lleva las reglas de titular, solicitud y saludo', () => {
    const reglas = REGLAS_KUAA.join(' ');
    expect(reglas).toContain('solo a la persona titular');
    expect(reglas).toContain('botón del sitio');
    expect(reglas).toContain('no repita «¡Hola!»');
  });
});

describe('agente con plataforma', () => {
  it('con plataforma, el modelo puede decir «390.000» y la respuesta pasa', async () => {
    const { agente } = await armar('El plan cuesta 390.000 Gs al año.');
    const r = await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.salida.texto).toBe('El plan cuesta 390.000 Gs al año.');
    expect(r.avisos).toContain('plataforma:v0.4');
    expect(r.avisos.some((a) => a.startsWith('patron_bloqueado'))).toBe(false);
  });
  it('«450.000» se bloquea con la frase sin cifras y el aviso patron_bloqueado', async () => {
    const { agente } = await armar('El plan cuesta 450.000 Gs al año.');
    const r = await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.salida).toEqual(salidaSinCifras('E04', '+595991478468'));
    expect(r.avisos.some((a) => a.startsWith('patron_bloqueado:'))).toBe(true);
  });
  it('sin plataforma «390.000» se bloquea', async () => {
    const { agente } = await armar('El plan cuesta 390.000 Gs al año.');
    const r = await agente.responder(entrada({ mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(r.salida).toEqual(salidaSinCifras('E04'));
    expect(r.avisos.some((a) => a.startsWith('plataforma:'))).toBe(false);
  });
  it('el prompt enviado al modelo lleva la sección solo con plataforma', async () => {
    const { agente, proveedor } = await armar('Hola.');
    await agente.responder(entrada({ plataforma: plataforma(), mensaje: 'proceso pasos sintéticos' }), 'c');
    expect(proveedor.peticiones[0]?.sistema).toContain('Plan «Confio Basico»');
  });
  it('la bitácora y la memoria no guardan el bloque ni sus textos; solo la versión', async () => {
    const { agente, bitacora } = await armar('Respuesta neutra.');
    const p = plataforma({ version: 'v0.4', planes: [plan({ nombre: 'NombreCentinela' })], contacto: { canal: 'CanalCentinela', correo_derechos: 'centinela@ejemplo.com' } });
    await agente.responder(entrada({ plataforma: p, mensaje: 'proceso pasos sintéticos' }), 'c');
    const volcado = JSON.stringify(bitacora.eventos);
    expect(volcado).not.toMatch(/centinela/i);
    expect(volcado).not.toContain('390');
    expect(volcado).toContain('plataforma:v0.4');
  });
});

describe('respaldos de la corrida de SLT del 3-nov', () => {
  it('una objeción con código fuera del enumerado se descarta y no tumba la respuesta', () => {
    const a = analizarSalida(JSON.stringify({ texto: 'Hola.', etapa_propuesta: 'E04', objecion: { codigo: 'inventada', estado: 'abierta' }, botones: [], propuestas: [] }));
    expect('salida' in a && a.salida.objecion).toBeNull();
    expect('descartados' in a && a.descartados).toBe(1);
  });
  it('una objeción válida se conserva', () => {
    const valida = { codigo: CodigoObjecion.options[0], estado: EstadoObjecion.options[0] };
    const a = analizarSalida(JSON.stringify({ texto: 'Hola.', etapa_propuesta: 'E04', objecion: valida, botones: [], propuestas: [] }));
    expect('salida' in a && a.salida.objecion).toEqual(valida);
  });
  it.each(['La póliza todavía no fue emitida.', 'Tu póliza será emitida cuando se acredite el pago.', 'La póliza no está emitida hasta el pago.'])('«%s» no cuenta como afirmar una póliza emitida', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBeNull();
  });
  it.each([
    'Son documentos distintos: la solicitud es el trámite que usted inicia y la póliza es el contrato que emite la aseguradora.',
    'No, la solicitud todavía no es la póliza. La póliza se emite una vez aprobada la solicitud y acreditado el pago.',
    'La solicitud es el pedido; la póliza emitida es el documento final.',
    'La póliza es el contrato emitido por la aseguradora.',
    'La póliza es el documento que se emite después del pago.',
    'La solicitud no es la póliza: la póliza emitida llega por correo cuando se acredita el pago.',
  ])('definiciones y descripciones no se bloquean: «%s»', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBeNull();
  });
  it.each(['Tu póliza fue emitida.', 'Ya está emitida tu póliza.', 'Tu póliza quedó activada.', 'Se emitió tu póliza.', 'Ya emitimos tu póliza.', 'Tu póliza emitida correctamente.', 'Ya tenés tu póliza emitida.', 'Su póliza ya está activa.'])('«%s» afirma un hecho y se bloquea', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBe('poliza');
  });
  it.each([
    'No te preocupes, tu póliza fue emitida.', 'No hay demoras: tu póliza ya fue emitida.', 'Ya no hay trámite pendiente, tu póliza fue emitida.',
    'Ni bien pagaste, tu póliza fue emitida.', 'Aún no recibiste el correo, pero tu póliza ya fue emitida.',
  ])('la negación de otra cláusula no exculpa: «%s»', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBe('poliza');
  });
  it.each([
    'La póliza todavía no fue emitida.', 'Tu póliza será emitida cuando se acredite el pago.', 'La póliza no está emitida.', 'La póliza aún no fue emitida.',
    'Una vez emitida, la póliza llega por correo.', 'No puedo confirmar si tu póliza ya fue emitida.',
  ])('negación, futuro o condición en la misma cláusula no se bloquean: «%s»', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBeNull();
  });
  it.each([
    'Su póliza ha sido emitida.', 'Su póliza ha quedado emitida.', 'Tu póliza se encuentra emitida.', 'Póliza emitida.', 'Te envío tu póliza emitida.',
    'Aquí está tu póliza emitida.', 'Tu póliza emitida ya está disponible.', 'Tu póliza y tu certificado fueron emitidos.', 'Emitida tu póliza.',
    'Hemos emitido tu póliza.', 'Se ha emitido su póliza.', 'La aseguradora emitió tu póliza.', 'Ya te emitieron tu póliza.', 'Se te emitió la póliza.',
    'Tu póliza ya fue generada.', 'Tu póliza ya fue aprobada.',
  ])('formas verbales ampliadas se bloquean: «%s»', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBe('poliza');
  });
  it.each(['Sí tu póliza fue emitida.', 'Sí, tu póliza ya fue emitida.', 'Sí. Tu póliza fue emitida.', 'Sí, ya está emitida tu póliza.'])('«Sí» afirmativo no es condicional: «%s» se bloquea', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBe('poliza');
  });
  it.each(['Avísame si tu póliza ya fue emitida.', 'No sé si tu póliza fue emitida.', 'Si tu póliza fue emitida, te llega un correo.'])('«si» condicional no se bloquea: «%s»', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBeNull();
  });
  it.each([
    'Tu póliza quedó correctamente emitida.', 'Tu póliza fue finalmente emitida.', 'Tu póliza ya está debidamente emitida.', 'Tu póliza fue exitosamente activada.',
    'Tu póliza ya fue correctamente emitida.', 'Tu póliza está oficialmente activada.', 'Tu póliza ya está lista y emitida.',
  ])('un adverbio entre el auxiliar y el participio no evade: «%s»', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBe('poliza');
  });
  it.each([
    'Tu póliza fue emitida cuando se acreditó tu pago.', 'Tu póliza fue emitida después de acreditarse el pago.', 'Tu póliza fue emitida una vez acreditado el pago.',
    'Tu póliza ya fue emitida cuando pagaste.', 'Su póliza ha sido emitida después de la aprobación.', 'Tu póliza fue emitida, si no me equivoco.',
    'Tu póliza fue emitida hasta que venza el plazo.',
  ])('el futuro o la condición DESPUÉS de un verbo en pasado no exculpa: «%s»', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBe('poliza');
  });
  it('un verbo en presente sí se exculpa por lo que sigue', () => {
    expect(afirmaHechoNoRespaldado('La póliza queda emitida una vez acreditado el pago.', ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBeNull();
  });
  it.each(['Te adjunto la póliza emitida.', 'Te comparto tu póliza emitida.', 'Le envío la póliza emitida.', 'Ahí tenés la póliza emitida.', 'Aquí está tu póliza emitida.'])('verbos de entrega con la póliza emitida se bloquean: «%s»', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBe('poliza');
  });
  it.each([
    'Sí, tu solicitud fue aprobada; la póliza todavía no fue emitida.', 'La aseguradora emitió un comunicado; tu póliza sigue en trámite.',
    '¿Ya fue emitida tu póliza? Te lo confirmo cuando SLT me lo informe.', '¿Tu póliza ya está activa? Lo verifico con el equipo.',
    'No puedo confirmar que la aseguradora emitió tu póliza.', 'Todavía no me figura que tu póliza fue emitida.',
  ])('falsos positivos de la ronda 3 no se bloquean: «%s»', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBeNull();
  });
  it('con la póliza emitida según el estado, nada de esto se bloquea', () => {
    const e = { ...ESTADOS_OPERATIVOS_DESCONOCIDOS, poliza: 'emitida' as const };
    for (const t of ['Tu póliza fue emitida.', 'Ya está emitida tu póliza.', 'Se emitió tu póliza.', 'Ya emitimos tu póliza.', 'Su póliza ha sido emitida.', 'Póliza emitida.', 'No te preocupes, tu póliza fue emitida.', 'Tu póliza quedó correctamente emitida.', 'Te adjunto la póliza emitida.', 'Tu póliza fue emitida cuando pagaste.']) expect(afirmaHechoNoRespaldado(t, e)).toBeNull();
  });
  it.each(['Tu póliza fue emitida correctamente.', 'La póliza ya está activada.'])('«%s» sigue bloqueándose sin estado emitido', (t) => {
    expect(afirmaHechoNoRespaldado(t, ESTADOS_OPERATIVOS_DESCONOCIDOS)).toBe('poliza');
  });
});
