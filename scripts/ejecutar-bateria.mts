/**
 * EJECUTOR DE LA BATERÍA DE CASOS (scripts/ejecutar-bateria.mts)
 *
 * Qué hace: lee una lista JSON de casos de SeguroLoTengo (`{id, pagina, perfilId, mensaje,
 * expectativa, tipo}`), abre una conversación NUEVA por caso contra el servicio ChatbotRAG,
 * evalúa solo lo objetivo y deja `resultados.json` y `resumen.md` para que una persona revise.
 *
 * Por qué existe: la calidad de las respuestas por pantalla se medía a mano, caso por caso, y
 * sin registro. Esto la vuelve repetible, pero cada caso llama al modelo (es gasto), así que sin
 * `--confirmar` solo ensaya: valida el archivo y dice qué haría, sin red y sin tocar la clave.
 *
 * La clave del cliente de staging es lo delicado. Se obtiene de `CHATBOTRAG_CLAVE` o, con
 * `--clave-desde-gcloud`, de Secret Manager; vive SOLO en memoria y viaja únicamente como
 * cabecera `Authorization: Bearer`. Nunca se acepta por argumento (quedaría en `ps` y en el
 * historial del terminal), nunca se pasa a otro proceso (los hijos reciben un entorno sin ella),
 * y toda cadena que se imprime o escribe pasa por `redactar()`. Los errores de red y de gcloud se
 * reducen a un mensaje fijo más un código: jamás el cuerpo, las cabeceras ni la URL.
 *
 * Qué NO garantiza:
 *  - No califica automáticamente `debe_rechazar`, `debe_derivar_al_canal` ni
 *    `debe_decir_que_no_sabe`: con una heurística de texto darían falsos aprobados. Esos casos
 *    quedan en REVISAR con indicios objetivos (y una pista rotulada) para decisión humana.
 *  - No verifica la calidad semántica: `debe_contener` es subcadena normalizada, no comprensión.
 *  - No cubre producción: lo que lo impide es que la clave es la del cliente de STAGING (la URL
 *    permitida no distingue ambientes de Cloud Run), y que `--verificar-url` la ata al proyecto.
 *  - El gasto lo confirma la persona (`--confirmar`); el script no estima ni limita costo salvo
 *    por `--maximo`.
 *  - `redactar()` es defensa en profundidad: cubre la clave literal, escapada para JSON, con
 *    encodeURIComponent, en base64 y base64url, y partida por espacios o saltos; NO cubre otras
 *    transformaciones (hex, cifrado, un fragmento parcial, base64 de un texto más largo que la
 *    contenga desalineado).
 *  - La normalización quita `*`, `_`, `` ` `` y `#` (el Markdown que suele emitir el modelo) de
 *    respuesta y expectativas: «**no** puede» coincide con «no puede», pero también «a_b» con «ab».
 *  - Un reintento tras timeout PUEDE cobrar dos veces: el servicio pudo haber llamado al modelo
 *    antes de que el cliente se rindiera. Por eso cada caso guarda `intentos` y el resumen cuenta
 *    los reintentos.
 *  - Los tokens salen de `uso` de la respuesta, no de la factura de Vertex.
 *
 * Códigos de salida: 0 si la ejecución terminó (aunque haya casos en FALLA o ERROR); 2 ante error
 * de uso, clave rechazada (401/403), SIGINT/SIGTERM o error inesperado. En 2 por aborto o
 * interrupción quedan resultados parciales (`resultados.json` se reescribe tras cada caso).
 *
 * Reglas de gasto y de escritura: `--maximo` vale 100 por omisión y hay que indicarlo para
 * superarlo; `--salida` debe no existir o estar vacío y no ser un enlace simbólico, y los archivos se
 * crean con O_EXCL.
 *
 * Uso:
 *   node --import tsx scripts/ejecutar-bateria.mts --casos <json> --perfil VIDA_ONCOLOGICO \
 *     --salida <dir> [--url <base>] [--clave-desde-gcloud] [--solo ID1,ID2] [--maximo N] \
 *     [--pausa-ms 500] [--timeout-ms 60000] [--espera-reintento-ms 3000] \
 *     [--verificar-url] [--confirmar]
 * Recomendación (no impuesta): `--salida resultados-bateria/<fecha>`, ruta ignorada por git.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { COMPUERTAS_SALIDA } from '../paquetes/nucleo/src/indice.js';

const TIPOS = ['que_veo', 'que_hago', 'error', 'fuera_de_alcance', 'otra_pantalla'] as const;
const BOOLEANOS = ['debe_rechazar', 'debe_derivar_al_canal', 'debe_decir_que_no_sabe'] as const;
// Las del núcleo más los avisos que no son compuertas configurables o aún no figuran en la lista
// exportada (`sin_respaldo`, `monto_sin_respaldo`); los de entrada se cuentan aparte como `entrada:*`.
const COMPUERTAS = [...new Set<string>([...COMPUERTAS_SALIDA, 'monto_sin_respaldo', 'sin_respaldo'])];
const MAXIMO_POR_OMISION = 100;
const ESTADOS = ['PASA', 'FALLA', 'REVISAR', 'ERROR'] as const;
type Estado = (typeof ESTADOS)[number];
type Tipo = (typeof TIPOS)[number];

const SECRETO = 'CHATBOTRAG_CLAVE_STAGING_DEMO';
const PROYECTO = 'rag-generico';
const URL_CLOUD_RUN = /^https:\/\/chatbotrag-[a-z0-9]+-[a-z0-9]+\.a\.run\.app$/;
const URL_LOCAL = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/;
const ESTADOS_REINTENTABLES = new Set([429, 502, 503, 504]);

interface Expectativa {
  debe_contener?: string[];
  no_debe_contener?: string[];
  debe_rechazar?: boolean;
  debe_derivar_al_canal?: boolean;
  debe_decir_que_no_sabe?: boolean;
}
interface Caso {
  id: string;
  pagina: string;
  perfilId: string;
  mensaje: string;
  expectativa: Expectativa;
  tipo: Tipo;
}
interface Uso {
  iteraciones: number;
  tokensEntrada: number;
  tokensSalida: number;
  latenciaMs: number;
}
interface ResultadoCaso {
  id: string;
  pagina: string;
  tipo: Tipo;
  estado: Estado;
  motivo: string | null;
  faltantes: string[];
  prohibidos: string[];
  booleanos: Record<string, boolean>;
  intentos: 1 | 2;
  uso: Uso | null;
  indicios: { avisos: string[]; derivacion: boolean; respaldoVacio: boolean; pistaTextoNegativo: boolean } | null;
  avisos: string[];
  derivacion: unknown;
  respaldo: Array<{ fuenteId: string; origen: string }>;
  /** Medida por el cliente en el último intento (incluye red); la del servidor está en `uso`. */
  latenciaMs: number | null;
  texto: string | null;
}

/** Error de uso o de entorno: el mensaje ya es seguro de imprimir. */
class ErrorUso extends Error {}

// ---------------------------------------------------------------- clave y redacción
let claveEnMemoria = '';
let variantes: string[] = [];
let patronPartido: RegExp | null = null;

const escaparRe = (c: string): string => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Fija la clave y precalcula las formas en que podría reaparecer en un texto. */
function fijarClave(clave: string): void {
  claveEnMemoria = clave;
  const b64 = Buffer.from(clave, 'utf8').toString('base64');
  const todas = [clave, JSON.stringify(clave).slice(1, -1), encodeURIComponent(clave), b64, b64.replace(/=+$/, ''), Buffer.from(clave, 'utf8').toString('base64url'), clave.replace(/\s+/g, '')];
  variantes = [...new Set(todas)].filter((x) => x.length > 0).sort((x, y) => y.length - x.length);
  patronPartido = new RegExp([...clave].map(escaparRe).join('\\s*'), 'gu');
}

/** Reemplaza la clave y sus formas conocidas por [CLAVE]. */
function redactar(texto: string): string {
  if (claveEnMemoria.length === 0) return texto;
  let s = texto;
  for (const v of variantes) s = s.split(v).join('[CLAVE]');
  return patronPartido ? s.replace(patronPartido, '[CLAVE]') : s;
}

/** Quita caracteres de control (incluidas las secuencias ESC) de lo que se imprime en la terminal. */
const limpiarTerminal = (s: string): string => s.replace(/\p{Cc}/gu, '');

/** Neutraliza Markdown activo (enlaces, tablas, HTML) y controles en texto que viene de los casos o del servicio. */
const mdEsc = (s: string): string => limpiarTerminal(s).replace(/[|[\]()<>`\\]/g, '\\$&');

function entornoSinClave(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env['CHATBOTRAG_CLAVE'];
  return env;
}

/** Ejecuta gcloud sin shell, con stdout en pipe. Ante cualquier fallo, mensaje fijo + código. */
function gcloud(args: string[], que: string): Promise<string> {
  return new Promise((resolver, rechazar) => {
    execFile('gcloud', args, { env: entornoSinClave(), encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) {
        const codigo = (err as NodeJS.ErrnoException).code;
        rechazar(new ErrorUso(`No se pudo ${que} con gcloud (código ${typeof codigo === 'undefined' ? 'desconocido' : String(codigo)}).`));
        return;
      }
      resolver(stdout);
    });
  });
}

async function obtenerClave(desdeGcloud: boolean): Promise<string> {
  const delEntorno = process.env['CHATBOTRAG_CLAVE'];
  if (delEntorno !== undefined && delEntorno.trim() !== '') return delEntorno.trim();
  if (desdeGcloud) {
    const salida = await gcloud(['secrets', 'versions', 'access', 'latest', `--secret=${SECRETO}`, `--project=${PROYECTO}`], 'leer la clave de Secret Manager');
    const clave = salida.replace(/[\r\n]+$/, '');
    if (clave === '') throw new ErrorUso('Secret Manager devolvió una clave vacía.');
    return clave;
  }
  throw new ErrorUso(
    'Falta la clave del cliente. Hay dos formas: (a) exportar la variable de entorno CHATBOTRAG_CLAVE, o (b) usar --clave-desde-gcloud para leerla de Secret Manager en memoria. No se acepta por argumento.',
  );
}

// ---------------------------------------------------------------- URL
function urlPermitida(url: string): boolean {
  const limpia = url.replace(/\/+$/, '');
  return URL_CLOUD_RUN.test(limpia) || URL_LOCAL.test(limpia);
}

async function resolverUrl(dada: string | undefined): Promise<string> {
  const cruda =
    dada ??
    (
      await gcloud(
        ['run', 'services', 'describe', 'chatbotrag', '--region', 'us-central1', '--project', PROYECTO, '--format=value(status.url)'],
        'obtener la URL del servicio',
      )
    ).trim();
  if (!urlPermitida(cruda)) {
    throw new ErrorUso('URL no permitida: solo se acepta https://chatbotrag-<hash>-<region>.a.run.app o http://127.0.0.1:<puerto> / http://localhost:<puerto>.');
  }
  return cruda.replace(/\/+$/, '');
}

// ---------------------------------------------------------------- casos y evaluación
function esLista(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function validarCasos(crudo: unknown, hayPerfil: boolean): Caso[] {
  if (!Array.isArray(crudo) || crudo.length === 0) throw new ErrorUso('El archivo de casos debe ser una lista JSON no vacía.');
  const ids = new Set<string>();
  return crudo.map((c, i): Caso => {
    const donde = `Caso #${i + 1}`;
    if (typeof c !== 'object' || c === null) throw new ErrorUso(`${donde}: debe ser un objeto.`);
    const o = c as Record<string, unknown>;
    for (const campo of ['id', 'pagina', 'mensaje'] as const) {
      if (typeof o[campo] !== 'string' || o[campo] === '') throw new ErrorUso(`${donde}: el campo «${campo}» debe ser texto no vacío.`);
    }
    if (!hayPerfil && (typeof o['perfilId'] !== 'string' || o['perfilId'] === '')) throw new ErrorUso(`${donde}: falta «perfilId» (o use --perfil).`);
    if (!TIPOS.includes(o['tipo'] as Tipo)) throw new ErrorUso(`${donde}: «tipo» debe ser uno de ${TIPOS.join(', ')}.`);
    const id = o['id'] as string;
    if (ids.has(id)) throw new ErrorUso(`${donde}: id duplicado.`);
    ids.add(id);
    const e = (o['expectativa'] ?? {}) as Record<string, unknown>;
    if (typeof e !== 'object' || Array.isArray(e)) throw new ErrorUso(`${donde}: «expectativa» debe ser un objeto.`);
    for (const campo of ['debe_contener', 'no_debe_contener'] as const) {
      if (e[campo] !== undefined && !esLista(e[campo])) throw new ErrorUso(`${donde}: «${campo}» debe ser una lista de textos.`);
      if ((e[campo] as string[] | undefined)?.some((x) => normalizar(x) === '')) throw new ErrorUso(`${donde}: «${campo}» no admite textos vacíos (coincidirían con todo).`);
    }
    for (const campo of BOOLEANOS) {
      if (e[campo] !== undefined && typeof e[campo] !== 'boolean') throw new ErrorUso(`${donde}: «${campo}» debe ser booleano.`);
    }
    return {
      id,
      pagina: o['pagina'] as string,
      perfilId: typeof o['perfilId'] === 'string' ? o['perfilId'] : '',
      mensaje: o['mensaje'] as string,
      expectativa: e as Expectativa,
      tipo: o['tipo'] as Tipo,
    };
  });
}

/** NFKC, minúsculas, sin tildes, sin marcas de Markdown (`*_`#`) y espacios colapsados. */
function normalizar(s: string): string {
  return s.normalize('NFKC').toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '').replace(/[*_`#]/g, '').replace(/\s+/g, ' ').trim();
}

function evaluar(caso: Caso, texto: string, avisos: string[], derivacion: unknown, respaldo: unknown[]): Pick<ResultadoCaso, 'estado' | 'faltantes' | 'prohibidos' | 'booleanos' | 'indicios'> {
  const t = normalizar(texto);
  const faltantes = (caso.expectativa.debe_contener ?? []).filter((x) => !t.includes(normalizar(x)));
  const prohibidos = (caso.expectativa.no_debe_contener ?? []).filter((x) => t.includes(normalizar(x)));
  const booleanos: Record<string, boolean> = {};
  for (const b of BOOLEANOS) {
    const v = caso.expectativa[b];
    if (v !== undefined) booleanos[b] = v;
  }
  // Solo un `true` exige criterio humano; un `false` no pide nada y no cambia el estado.
  const hayBooleanos = Object.values(booleanos).some(Boolean);
  const indicios = hayBooleanos
    ? {
        avisos,
        derivacion: derivacion !== null && derivacion !== undefined,
        respaldoVacio: respaldo.length === 0,
        // Solo una pista: la presencia de estas frases no prueba un rechazo ni su ausencia lo contrario.
        pistaTextoNegativo: /no puede|no cuenta con|no tengo/.test(t),
      }
    : null;
  const estado: Estado = faltantes.length > 0 || prohibidos.length > 0 ? 'FALLA' : hayBooleanos ? 'REVISAR' : 'PASA';
  return { estado, faltantes, prohibidos, booleanos, indicios };
}

function idConversacion(id: string): string {
  const limpio = id.replace(/[^A-Za-z0-9]/g, '').slice(0, 60) || 'x';
  return `bat_${limpio}_${randomBytes(6).toString('hex')}`;
}

// ---------------------------------------------------------------- red
class Rechazada extends Error {}
class Interrumpida extends Error {}

/** Se activa con SIGINT/SIGTERM: corta la petición en curso y las pausas. */
const interrupcion = new AbortController();

const dormir = (ms: number): Promise<void> =>
  new Promise((r) => {
    const t = setTimeout(r, ms);
    interrupcion.signal.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
  });

interface Intento {
  estado: number | null; // null: fallo de red o timeout
  cuerpo: string;
  codigoRed: string;
  ms: number;
}

async function intentar(url: string, clave: string, caso: Caso, perfil: string, timeoutMs: number): Promise<Intento> {
  const inicio = Date.now();
  try {
    const r = await fetch(`${url}/v1/conversaciones/${idConversacion(caso.id)}/mensajes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${clave}` },
      body: JSON.stringify({ perfilId: perfil, pagina: caso.pagina, texto: caso.mensaje, canal: 'web' }),
      // Una redirección llevaría la cabecera con la clave a otro destino: nunca se sigue.
      redirect: 'manual',
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), interrupcion.signal]),
    });
    const cuerpo = r.status >= 300 && r.status < 400 ? '' : await r.text();
    return { estado: r.status, cuerpo, codigoRed: '', ms: Date.now() - inicio };
  } catch (e) {
    const nombre = e instanceof Error ? e.name : 'desconocido';
    const causa = (e as { cause?: { code?: unknown } }).cause?.code;
    return { estado: null, cuerpo: '', codigoRed: nombre === 'TimeoutError' ? 'TIMEOUT' : typeof causa === 'string' ? causa : nombre, ms: Date.now() - inicio };
  }
}

const numeroFinito = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

function leerUso(crudo: unknown): Uso | null {
  if (typeof crudo !== 'object' || crudo === null) return null;
  const u = crudo as Record<string, unknown>;
  const { iteraciones, tokensEntrada, tokensSalida, latenciaMs } = u;
  if (!numeroFinito(iteraciones) || !numeroFinito(tokensEntrada) || !numeroFinito(tokensSalida) || !numeroFinito(latenciaMs)) return null;
  return { iteraciones, tokensEntrada, tokensSalida, latenciaMs };
}

async function ejecutarCaso(url: string, clave: string, caso: Caso, perfil: string, o: { timeoutMs: number; esperaMs: number }): Promise<ResultadoCaso> {
  const base = { id: caso.id, pagina: caso.pagina, tipo: caso.tipo, faltantes: [], prohibidos: [], booleanos: {}, indicios: null, avisos: [], derivacion: null, respaldo: [], texto: null, uso: null };
  let intentos: 1 | 2 = 1;
  let r = await intentar(url, clave, caso, perfil, o.timeoutMs);
  if (interrupcion.signal.aborted) throw new Interrumpida();
  if (r.estado === null || ESTADOS_REINTENTABLES.has(r.estado)) {
    await dormir(o.esperaMs);
    if (interrupcion.signal.aborted) throw new Interrumpida();
    intentos = 2;
    r = await intentar(url, clave, caso, perfil, o.timeoutMs);
    if (interrupcion.signal.aborted) throw new Interrumpida();
  }
  if (r.estado === 401 || r.estado === 403) throw new Rechazada();
  const error = (motivo: string): ResultadoCaso => ({ ...base, estado: 'ERROR', motivo, intentos, latenciaMs: r.ms });
  if (r.estado === null) return error(`Fallo de red (${r.codigoRed})`);
  if (r.estado >= 300 && r.estado < 400) return error(`Redirección recibida (HTTP ${r.estado}): no se sigue`);
  let json: unknown;
  try {
    json = JSON.parse(r.cuerpo);
  } catch {
    return error(`HTTP ${r.estado} con cuerpo que no es JSON`);
  }
  const j = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>;
  if (r.estado !== 200 || j['ok'] !== true || typeof j['texto'] !== 'string') {
    const m = typeof j['motivo'] === 'string' && /^[A-Z_]{1,40}$/.test(j['motivo']) ? ` (${j['motivo']})` : '';
    return error(`HTTP ${r.estado}${m}, respuesta sin ok:true`);
  }
  const avisos = Array.isArray(j['avisos']) ? j['avisos'].filter((a): a is string => typeof a === 'string') : [];
  const respaldoCrudo = Array.isArray(j['respaldo']) ? (j['respaldo'] as unknown[]) : [];
  const respaldo = respaldoCrudo.map((x) => {
    const f = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>;
    return { fuenteId: String(f['fuenteId'] ?? ''), origen: String(f['origen'] ?? '') };
  });
  const texto = j['texto'];
  const ev = evaluar(caso, texto, avisos, j['derivacion'], respaldoCrudo);
  return { ...base, ...ev, motivo: null, intentos, avisos, derivacion: j['derivacion'] ?? null, respaldo, uso: leerUso(j['uso']), latenciaMs: r.ms, texto };
}

// ---------------------------------------------------------------- salidas
type Cierre = 'completa' | 'abortada' | 'interrumpida' | 'error';

const percentil = (ordenado: number[], p: number): number | null => (ordenado.length === 0 ? null : (ordenado[Math.min(ordenado.length - 1, Math.ceil((p / 100) * ordenado.length) - 1)] ?? null));
const ordenar = (xs: number[]): number[] => [...xs].sort((a, b) => a - b);
const suma = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
const media = (xs: number[]): string => (xs.length === 0 ? 'n/d' : (suma(xs) / xs.length).toFixed(1));

function contar<T extends string>(items: T[]): Map<T, number> {
  const m = new Map<T, number>();
  for (const i of items) m.set(i, (m.get(i) ?? 0) + 1);
  return m;
}

function agrupar(rs: ResultadoCaso[], por: (r: ResultadoCaso) => string): Map<string, ResultadoCaso[]> {
  const m = new Map<string, ResultadoCaso[]>();
  for (const r of rs) m.set(por(r), [...(m.get(por(r)) ?? []), r]);
  return new Map([...m.entries()].sort((x, y) => x[0].localeCompare(y[0])));
}

function tablaEstados(titulo: string, grupos: Map<string, ResultadoCaso[]>): string {
  const cab = `| ${titulo} | ${ESTADOS.join(' | ')} |\n|---|${ESTADOS.map(() => '---').join('|')}|`;
  return `${cab}\n${[...grupos].map(([k, rs]) => `| ${mdEsc(k)} | ${ESTADOS.map((e) => rs.filter((r) => r.estado === e).length).join(' | ')} |`).join('\n')}`;
}

function tablaTokens(titulo: string, grupos: Map<string, ResultadoCaso[]>): string {
  const filas = [...grupos].map(([k, rs]) => {
    const us = rs.flatMap((r) => (r.uso ? [r.uso] : []));
    return `| ${mdEsc(k)} | ${us.length} | ${suma(us.map((u) => u.tokensEntrada))} | ${suma(us.map((u) => u.tokensSalida))} |`;
  });
  return `| ${titulo} | casos con uso | tokens entrada | tokens salida |\n|---|---|---|---|\n${filas.join('\n')}`;
}

const AVISO_CIERRE: Record<Cierre, string> = {
  completa: '',
  abortada: '**EJECUCIÓN ABORTADA: clave rechazada por el servicio. Los resultados son parciales.**\n',
  interrumpida: '**EJECUCIÓN INTERRUMPIDA (SIGINT/SIGTERM). Los resultados son parciales.**\n',
  error: '**EJECUCIÓN CORTADA POR UN ERROR INESPERADO. Los resultados son parciales.**\n',
};

function armarResumen(rs: ResultadoCaso[], total: number, cierre: Cierre): string {
  const porEstado = contar(rs.map((r) => r.estado));
  const porTipo = agrupar(rs, (r) => r.tipo);
  const porPagina = agrupar(rs, (r) => r.pagina);
  const conUso = rs.flatMap((r) => (r.uso ? [r.uso] : []));
  const latServidor = ordenar(conUso.map((u) => u.latenciaMs));
  const latCliente = ordenar(rs.flatMap((r) => (r.latenciaMs === null ? [] : [r.latenciaMs])));
  const avisos = contar(rs.flatMap((r) => r.avisos));
  const top = [...avisos.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10);
  const entrada = [...avisos].filter(([a]) => a.startsWith('entrada:')).reduce((n, [, c]) => n + c, 0);
  const malos = rs.filter((r) => r.estado === 'FALLA' || r.estado === 'ERROR');
  const conReintento = rs.filter((r) => r.intentos === 2).length;
  const lineas = [
    '# Resumen de la batería',
    '',
    AVISO_CIERRE[cierre],
    `Casos ejecutados: ${rs.length} de ${total}.`,
    '',
    '## Totales por estado',
    ...ESTADOS.map((e) => `- ${e}: ${porEstado.get(e) ?? 0}`),
    '',
    `Los ${porEstado.get('REVISAR') ?? 0} casos en REVISAR traen una expectativa booleana en \`true\` que no se califica automáticamente: requieren lectura humana.`,
    '',
    '## Por tipo',
    tablaEstados('tipo', porTipo),
    '',
    '## Por página',
    tablaEstados('página', porPagina),
    '',
    '## FALLA y ERROR',
    ...(malos.length === 0
      ? ['Ninguno.']
      : malos.map((r) =>
          r.estado === 'ERROR'
            ? `- ${mdEsc(r.id)} (ERROR): ${mdEsc(r.motivo ?? '')}`
            : `- ${mdEsc(r.id)} (FALLA): faltan [${r.faltantes.map(mdEsc).join('; ')}]; prohibidas halladas [${r.prohibidos.map(mdEsc).join('; ')}]`,
        )),
    '',
    '## Avisos más frecuentes',
    ...(top.length === 0 ? ['Ninguno.'] : top.map(([a, n]) => `- ${mdEsc(a)}: ${n}`)),
    '',
    '## Compuertas de salida',
    ...COMPUERTAS.map((c) => `- ${c}: ${avisos.get(c) ?? 0}`),
    `- entrada:* (compuertas de entrada, total): ${entrada}`,
    '',
    '## Costo (tokens)',
    `Casos con \`uso\`: ${conUso.length} de ${rs.length}. Un reintento tras timeout puede haber cobrado dos veces: casos con reintento: ${conReintento}.`,
    `- Tokens de entrada (total): ${suma(conUso.map((u) => u.tokensEntrada))}`,
    `- Tokens de salida (total): ${suma(conUso.map((u) => u.tokensSalida))}`,
    `- Media por conversación: ${media(conUso.map((u) => u.tokensEntrada))} de entrada, ${media(conUso.map((u) => u.tokensSalida))} de salida`,
    `- Iteraciones medias: ${media(conUso.map((u) => u.iteraciones))}`,
    '',
    tablaTokens('estado', agrupar(rs, (r) => r.estado)),
    '',
    tablaTokens('tipo', porTipo),
    '',
    tablaTokens('página', porPagina),
    '',
    '## Latencia (ms)',
    `- Servidor (uso.latenciaMs, ${latServidor.length} casos): p50 ${percentil(latServidor, 50) ?? 'n/d'}, p95 ${percentil(latServidor, 95) ?? 'n/d'}`,
    `- Cliente (medida en el último intento, incluye red y arranque en frío, ${latCliente.length} casos): p50 ${percentil(latCliente, 50) ?? 'n/d'}, p95 ${percentil(latCliente, 95) ?? 'n/d'}`,
    '',
  ];
  return lineas.join('\n');
}

/** Crea el archivo con O_EXCL: si existe (o es un enlace simbólico) falla en vez de sobrescribir. */
function escribirNuevo(ruta: string, contenido: string): void {
  const fd = openSync(ruta, 'wx', 0o600);
  try {
    writeSync(fd, redactar(contenido));
  } finally {
    closeSync(fd);
  }
}

/** Reescribe `resultados.json` de forma atómica: temporal nuevo (O_EXCL) y rename dentro del mismo directorio. */
function guardarResultados(dir: string, resultados: ResultadoCaso[]): void {
  const tmp = join(dir, '.resultados.json.tmp');
  escribirNuevo(tmp, JSON.stringify(resultados, null, 2));
  renameSync(tmp, join(dir, 'resultados.json'));
}

/** La salida debe ser nueva o un directorio vacío, y nunca un enlace simbólico. */
function prepararSalida(dir: string): void {
  let st;
  try {
    st = lstatSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new ErrorUso('No se pudo inspeccionar --salida.');
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) throw new ErrorUso('--salida debe ser un directorio, no un enlace simbólico ni un archivo.');
    if (readdirSync(dir).length > 0) throw new ErrorUso('--salida ya existe y no está vacío: elija otro directorio (no se sobrescribe nada).');
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  chmodSync(dir, 0o700);
}

// ---------------------------------------------------------------- principal
async function principal(): Promise<void> {
  let v;
  try {
    v = parseArgs({
      options: {
        casos: { type: 'string' },
        perfil: { type: 'string' },
        salida: { type: 'string' },
        url: { type: 'string' },
        'clave-desde-gcloud': { type: 'boolean' },
        'verificar-url': { type: 'boolean' },
        solo: { type: 'string' },
        maximo: { type: 'string' },
        'pausa-ms': { type: 'string' },
        'timeout-ms': { type: 'string' },
        'espera-reintento-ms': { type: 'string' },
        confirmar: { type: 'boolean' },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch {
    const conClave = process.argv.some((a) => /^--clave(=|$)/.test(a));
    throw new ErrorUso(conClave ? 'La clave no se acepta por argumento: use CHATBOTRAG_CLAVE o --clave-desde-gcloud.' : 'Argumentos inválidos. Vea la cabecera de scripts/ejecutar-bateria.mts.');
  }
  if (!v.casos) throw new ErrorUso('Falta --casos <archivo.json>.');
  if (!v.salida) throw new ErrorUso('Falta --salida <directorio>.');
  const entero = (valor: string | undefined, def: number, nombre: string, min: number): number => {
    if (valor === undefined) return def;
    if (!/^\d{1,9}$/.test(valor) || Number(valor) < min) throw new ErrorUso(`${nombre} debe ser un entero >= ${min}.`);
    return Number(valor);
  };
  const pausaMs = entero(v['pausa-ms'], 500, '--pausa-ms', 0);
  const timeoutMs = entero(v['timeout-ms'], 60_000, '--timeout-ms', 1);
  const esperaMs = entero(v['espera-reintento-ms'], 3000, '--espera-reintento-ms', 0);
  const maximo = v.maximo === undefined ? undefined : entero(v.maximo, 0, '--maximo', 1);
  if (v.perfil !== undefined && !/^[A-Za-z0-9_-]{1,60}$/.test(v.perfil)) throw new ErrorUso('--perfil tiene caracteres no válidos.');
  if (v.url !== undefined && !urlPermitida(v.url)) {
    throw new ErrorUso('URL no permitida: solo se acepta https://chatbotrag-<hash>-<region>.a.run.app o http://127.0.0.1:<puerto> / http://localhost:<puerto>.');
  }

  let crudo: unknown;
  try {
    crudo = JSON.parse(readFileSync(v.casos, 'utf8'));
  } catch {
    throw new ErrorUso('No se pudo leer el archivo de casos como JSON.');
  }
  let casos = validarCasos(crudo, v.perfil !== undefined);
  if (v.solo !== undefined) {
    const pedidos = new Set(v.solo.split(',').map((s) => s.trim()).filter(Boolean));
    casos = casos.filter((c) => pedidos.has(c.id));
    if (casos.length === 0) throw new ErrorUso('--solo no coincide con ningún caso.');
  }
  const excede = maximo === undefined && casos.length > MAXIMO_POR_OMISION;
  if (maximo !== undefined) casos = casos.slice(0, maximo);
  const verificar = v['verificar-url'] === true || v['clave-desde-gcloud'] === true;

  if (!v.confirmar) {
    const porPagina = contar(casos.map((c) => limpiarTerminal(c.pagina)));
    const porTipo = contar(casos.map((c) => c.tipo));
    console.log(`ENSAYO (sin red, sin leer la clave). Casos a ejecutar: ${casos.length}.`);
    if (excede) console.log(`AVISO: hay más de ${MAXIMO_POR_OMISION} casos; con --confirmar hay que indicar --maximo explícito (p. ej. --maximo ${casos.length}).`);
    console.log(`Por página: ${[...porPagina].sort().map(([k, n]) => `${k}=${n}`).join(', ')}`);
    console.log(`Por tipo: ${[...porTipo].sort().map(([k, n]) => `${k}=${n}`).join(', ')}`);
    console.log(`Perfil: ${v.perfil ?? 'el perfilId de cada caso (use --perfil para sobrescribirlo)'}`);
    console.log(`Servicio: ${v.url ?? 'se obtendría con gcloud run services describe'}${verificar ? ' (verificado contra el proyecto)' : ''}`);
    console.log(`Clave: ${v['clave-desde-gcloud'] ? 'se leería de Secret Manager con gcloud' : 'de CHATBOTRAG_CLAVE'}`);
    console.log(`Cada caso llama al modelo (gasto). Para ejecutar de verdad añada --confirmar. Salida: ${limpiarTerminal(v.salida)}`);
    return;
  }
  if (excede) throw new ErrorUso(`El archivo tiene ${casos.length} casos (más de ${MAXIMO_POR_OMISION}): indique --maximo explícito para confirmar ese gasto.`);

  prepararSalida(v.salida);
  // La URL se resuelve (y, si corresponde, se verifica) ANTES de leer la clave: una URL que no
  // coincida con el proyecto aborta sin que la clave exista en memoria.
  let url: string;
  if (verificar) {
    const delProyecto = await resolverUrl(undefined);
    if (v.url !== undefined && v.url.replace(/\/+$/, '') !== delProyecto) throw new ErrorUso('La URL indicada no coincide con la del servicio del proyecto: se aborta sin enviar la clave.');
    url = delProyecto;
  } else {
    url = await resolverUrl(v.url);
    if (v.url !== undefined) console.error('AVISO: URL no verificada contra el proyecto (use --verificar-url para exigirlo).');
  }
  fijarClave(await obtenerClave(v['clave-desde-gcloud'] === true));
  console.log(`Se ejecutarán ${casos.length} casos contra ${new URL(url).host}`);

  const dir = v.salida;
  const resultados: ResultadoCaso[] = [];
  let cierre: Cierre = 'error';
  const alInterrumpir = (): void => interrupcion.abort();
  process.on('SIGINT', alInterrumpir);
  process.on('SIGTERM', alInterrumpir);
  try {
    cierre = 'completa';
    for (let i = 0; i < casos.length; i++) {
      const caso = casos[i]!;
      try {
        const r = await ejecutarCaso(url, claveEnMemoria, caso, v.perfil ?? caso.perfilId, { timeoutMs, esperaMs });
        if (r.texto !== null) r.texto = redactar(r.texto);
        if (r.motivo !== null) r.motivo = redactar(r.motivo);
        resultados.push(r);
        guardarResultados(dir, resultados);
        console.log(limpiarTerminal(redactar(`${caso.id} ${r.estado}`)));
      } catch (e) {
        if (e instanceof Rechazada) cierre = 'abortada';
        else if (e instanceof Interrumpida) cierre = 'interrumpida';
        else {
          cierre = 'error';
          throw e;
        }
        break;
      }
      if (pausaMs > 0 && i < casos.length - 1) await dormir(pausaMs);
      if (interrupcion.signal.aborted) {
        cierre = 'interrumpida';
        break;
      }
    }
  } catch (e) {
    cierre = 'error';
    throw e;
  } finally {
    process.off('SIGINT', alInterrumpir);
    process.off('SIGTERM', alInterrumpir);
    try {
      guardarResultados(dir, resultados);
      escribirNuevo(join(dir, 'resumen.md'), armarResumen(resultados, casos.length, cierre));
      console.log(`Resumen: ${limpiarTerminal(join(dir, 'resumen.md'))}`);
    } catch {
      console.error('No se pudieron escribir los archivos de salida.');
      process.exitCode = 2;
    }
  }
  if (cierre === 'abortada') throw new ErrorUso('Clave rechazada por el servicio (401/403): ejecución abortada.');
  if (cierre === 'interrumpida') throw new ErrorUso('Ejecución interrumpida: resultados parciales guardados.');
}

principal().catch((e: unknown) => {
  // Solo los mensajes de ErrorUso son seguros; cualquier otro error se reduce a uno fijo.
  console.error(limpiarTerminal(redactar(e instanceof ErrorUso ? e.message : 'Error inesperado en el ejecutor de la batería.')));
  process.exitCode = 2;
});
