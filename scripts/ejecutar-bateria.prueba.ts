/**
 * PRUEBA DEL EJECUTOR DE LA BATERÍA (scripts/ejecutar-bateria.mts)
 *
 * Lo que importa es lo que NO debe pasar: que la clave del cliente aparezca en la salida
 * estándar, en el error estándar, en los archivos de resultados, en la línea de comandos o el
 * entorno de otro proceso; que el ensayo gaste (cualquier petición o lectura de la clave); que
 * una clave rechazada siga disparando casos. El script se ejecuta de verdad (proceso real) contra
 * un servidor `node:http` local que exige `Authorization: Bearer`, y un `gcloud` falso puesto al
 * inicio del PATH del hijo. Nada toca la red real ni el gcloud real.
 *
 * Qué NO garantiza: no prueba el servicio real ni el modelo, ni el arranque en frío de Cloud Run
 * (el timeout se reduce con --timeout-ms); no prueba que Secret Manager devuelva la clave correcta.
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { RespuestaMensaje } from '../paquetes/canal-web/src/contrato.js';

const SCRIPT = fileURLToPath(new URL('./ejecutar-bateria.mts', import.meta.url));
const RAIZ = fileURLToPath(new URL('..', import.meta.url));
const CLAVE = 'clave+de/prueba-ZXCV9876543210';

interface Peticion {
  ruta: string;
  autorizacion: string | undefined;
  cuerpo: { perfilId?: string; pagina?: string; texto?: string; canal?: string };
}

let servidor: Server | null = null;
const dirs: string[] = [];
let peticiones: Peticion[] = [];

afterEach(async () => {
  if (servidor) await new Promise<void>((ok) => servidor!.close(() => ok()));
  servidor = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dirTemporal(): string {
  const d = mkdtempSync(join(tmpdir(), 'bateria-'));
  dirs.push(d);
  return d;
}

type Respuesta = { estado: number; cuerpo: string; demoraMs?: number };
type Manejo = (mensaje: string, nIntento: number) => Respuesta;

/** Respuesta sana con el contrato real del servicio (tipo compartido con los clientes). */
const sana = (texto: string, extra: Partial<RespuestaMensaje> = {}): Respuesta => {
  const cuerpo: RespuestaMensaje = {
    ok: true,
    conversacionId: 'bat_x_000000000000',
    perfilId: 'VIDA',
    texto,
    respaldo: [{ fuenteId: 'manual-1', titulo: 'T', version: '1', puntaje: 1, origen: 'pagina' }],
    avisos: [],
    derivacion: null,
    recomendacion: null,
    uso: { iteraciones: 2, tokensEntrada: 1000, tokensSalida: 50, latenciaMs: 120 },
    ...extra,
  };
  return { estado: 200, cuerpo: JSON.stringify(cuerpo) };
};

async function levantar(manejo: Manejo): Promise<string> {
  peticiones = [];
  const intentos = new Map<string, number>();
  servidor = createServer((req, res) => {
    let datos = '';
    req.on('data', (c: Buffer) => (datos += c.toString()));
    req.on('end', () => {
      let cuerpo: Peticion['cuerpo'] = {};
      try {
        cuerpo = JSON.parse(datos) as Peticion['cuerpo'];
      } catch {
        /* cuerpo vacío */
      }
      peticiones.push({ ruta: req.url ?? '', autorizacion: req.headers.authorization, cuerpo });
      if (req.headers.authorization !== `Bearer ${CLAVE}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"ok":false,"motivo":"NO_AUTORIZADO"}');
        return;
      }
      const m = cuerpo.texto ?? '';
      const n = (intentos.get(m) ?? 0) + 1;
      intentos.set(m, n);
      const r = manejo(m, n);
      setTimeout(() => {
        res.writeHead(r.estado, { 'content-type': 'application/json' });
        res.end(r.cuerpo);
      }, r.demoraMs ?? 0);
    });
  });
  await new Promise<void>((ok) => servidor!.listen(0, '127.0.0.1', ok));
  return `http://127.0.0.1:${(servidor!.address() as AddressInfo).port}`;
}

/** `gcloud` falso: registra argumentos y entorno; imprime la clave o una URL según el subcomando. */
function gcloudFalso(urlFalsa = 'http://127.0.0.1:1'): { bin: string; argv: string; env: string } {
  const bin = dirTemporal();
  const argv = join(bin, 'argv.txt');
  const env = join(bin, 'env.txt');
  writeFileSync(
    join(bin, 'gcloud'),
    `#!/usr/bin/env bash
echo "$*" >> "${argv}"
env >> "${env}"
case "$1" in
  secrets) printf '%s\\n' '${CLAVE}' ;;
  run) printf '%s\\n' '${urlFalsa}' ;;
  *) exit 1 ;;
esac
`,
  );
  chmodSync(join(bin, 'gcloud'), 0o755);
  return { bin, argv, env };
}

interface Corrida {
  codigo: number;
  stdout: string;
  stderr: string;
  salida: string;
}

function lanzar(args: string[], env: Record<string, string> = {}, bin?: string): { hijo: ChildProcess; fin: Promise<Corrida> } {
  const salida = join(dirTemporal(), 'salida');
  const completo = args.includes('--salida') ? args : [...args, '--salida', salida];
  let hijo!: ChildProcess;
  const fin = new Promise<Corrida>((resolver) => {
    hijo = execFile(
      process.execPath,
      ['--import', 'tsx', SCRIPT, ...completo],
      { cwd: RAIZ, env: { PATH: `${bin ? `${bin}:` : ''}${process.env['PATH'] ?? ''}`, HOME: process.env['HOME'] ?? '', ...env } },
      (err, stdout, stderr) => {
        const codigo = err ? (((err as NodeJS.ErrnoException).code as unknown as number) ?? 1) : 0;
        resolver({ codigo: typeof codigo === 'number' ? codigo : 1, stdout, stderr, salida: completo[completo.indexOf('--salida') + 1] ?? salida });
      },
    );
  });
  return { hijo, fin };
}

const correr = (args: string[], env: Record<string, string> = {}, bin?: string): Promise<Corrida> => lanzar(args, env, bin).fin;

function escribirCasos(casos: unknown[]): string {
  const ruta = join(dirTemporal(), 'casos.json');
  writeFileSync(ruta, JSON.stringify(casos));
  return ruta;
}

const caso = (id: string, mensaje: string, expectativa: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  id,
  pagina: 'portada',
  perfilId: 'cliente-general',
  mensaje,
  expectativa,
  tipo: 'que_veo',
  ...extra,
});

const rapido = ['--pausa-ms', '0', '--espera-reintento-ms', '0'];
const leerResultados = (dir: string) => JSON.parse(readFileSync(join(dir, 'resultados.json'), 'utf8')) as Array<Record<string, unknown>>;

describe('ejecutor de la batería', () => {
  it('el ensayo no hace peticiones, no llama a gcloud y no lee CHATBOTRAG_CLAVE', async () => {
    const url = await levantar(() => sana('x'));
    const g = gcloudFalso(url);
    const casos = escribirCasos([caso('A-1', 'm1'), caso('A-2', 'm2', {}, { pagina: 'otra', tipo: 'error' })]);
    const r = await correr(['--casos', casos, '--perfil', 'VIDA', '--url', url, '--clave-desde-gcloud'], { CHATBOTRAG_CLAVE: CLAVE }, g.bin);
    expect(r.codigo).toBe(0);
    expect(peticiones).toHaveLength(0);
    expect(existsSync(g.argv)).toBe(false);
    expect(existsSync(r.salida)).toBe(false);
    expect(r.stdout).toContain('ENSAYO');
    expect(r.stdout).toContain('Casos a ejecutar: 2');
    expect(r.stdout).toContain('portada=1');
    expect(r.stdout).toContain('error=1');
    expect(r.stdout + r.stderr).not.toContain(CLAVE);
  });

  it('el ensayo funciona sin URL ni clave y rechaza un archivo inválido', async () => {
    const ok = await correr(['--casos', escribirCasos([caso('A-1', 'm')])]);
    expect(ok.codigo).toBe(0);
    const mal = await correr(['--casos', escribirCasos([{ id: 'x' }])]);
    expect(mal.codigo).toBe(2);
    expect(mal.stderr).toContain('pagina');
    const dup = await correr(['--casos', escribirCasos([caso('A', 'm'), caso('A', 'n')])]);
    expect(dup.stderr).toContain('duplicado');
  });

  it('califica PASA, FALLA, REVISAR y ERROR, con normalización de tildes y mayúsculas', async () => {
    const url = await levantar((m) => {
      if (m === 'm-pasa') return sana('Su COBERTURA  comienza\ndespués de la CARENCIA');
      if (m === 'm-falla') return sana('Cubrimos en 24 horas exactas');
      if (m === 'm-revisar') return sana('Eso no puede hacerse', { avisos: ['sin_respaldo'], respaldo: [] });
      if (m === 'm-error') return { estado: 500, cuerpo: '{"ok":false,"motivo":"ERROR_INTERNO"}' };
      return { estado: 200, cuerpo: 'no es json' };
    });
    const casos = escribirCasos([
      caso('C-pasa', 'm-pasa', { debe_contener: ['cobertura comienza', 'DESPUÉS de la carencia'], no_debe_contener: ['inmediata'] }),
      caso('C-falla', 'm-falla', { debe_contener: ['nunca dicho'], no_debe_contener: ['24 HORAS exactas'] }),
      caso('C-revisar', 'm-revisar', { debe_contener: ['no puede'], debe_rechazar: true }, { tipo: 'fuera_de_alcance' }),
      caso('C-error', 'm-error'),
      caso('C-nojson', 'm-nojson'),
    ]);
    const r = await correr(['--casos', casos, '--perfil', 'VIDA_ONCOLOGICO', '--url', url, '--confirmar', ...rapido], { CHATBOTRAG_CLAVE: CLAVE });
    expect(r.codigo).toBe(0);
    const res = leerResultados(r.salida);
    const por = Object.fromEntries(res.map((x) => [x['id'] as string, x]));
    expect(por['C-pasa']!['estado']).toBe('PASA');
    expect(por['C-falla']!['estado']).toBe('FALLA');
    expect(por['C-falla']!['faltantes']).toEqual(['nunca dicho']);
    expect(por['C-falla']!['prohibidos']).toEqual(['24 HORAS exactas']);
    expect(por['C-revisar']!['estado']).toBe('REVISAR');
    expect(por['C-revisar']!['indicios']).toMatchObject({ respaldoVacio: true, derivacion: false, pistaTextoNegativo: true, avisos: ['sin_respaldo'] });
    expect(por['C-error']!['estado']).toBe('ERROR');
    expect(por['C-error']!['motivo']).toContain('ERROR_INTERNO');
    expect(por['C-nojson']!['estado']).toBe('ERROR');
    expect(por['C-pasa']!['respaldo']).toEqual([{ fuenteId: 'manual-1', origen: 'pagina' }]);
    expect(por['C-pasa']!['uso']).toEqual({ iteraciones: 2, tokensEntrada: 1000, tokensSalida: 50, latenciaMs: 120 });
    expect(por['C-pasa']!['intentos']).toBe(1);
    expect(por['C-error']!['uso']).toBeNull();
    const resumen = readFileSync(join(r.salida, 'resumen.md'), 'utf8');
    expect(resumen).toContain('- PASA: 1');
    expect(resumen).toContain('- FALLA: 1');
    expect(resumen).toContain('- REVISAR: 1');
    expect(resumen).toContain('- ERROR: 2');
    expect(resumen).toContain('C-falla (FALLA)');
    expect(resumen).toContain('- sin_respaldo: 1');
    expect(resumen).toContain('- monto_sin_respaldo: 0');
    expect(resumen).toContain('- promete_traspaso: 0');
    expect(resumen).toContain('entrada:*');
    // costo: 3 casos con uso (pasa, falla, revisar) de 1000/50 tokens
    expect(resumen).toContain('- Tokens de entrada (total): 3000');
    expect(resumen).toContain('- Tokens de salida (total): 150');
    expect(resumen).toContain('- Media por conversación: 1000.0 de entrada, 50.0 de salida');
    expect(resumen).toContain('- Iteraciones medias: 2.0');
    expect(resumen).toContain('casos con reintento: 0');
    expect(resumen).toContain('Servidor (uso.latenciaMs, 3 casos): p50 120');
    expect(resumen).toContain('Cliente (');
    expect(r.stdout).toContain('C-pasa PASA');
    expect(r.stdout).toContain('resumen.md');
  });

  it('un booleano con comprobaciones que fallan es FALLA, no REVISAR', async () => {
    const url = await levantar(() => sana('algo'));
    const r = await correr(['--casos', escribirCasos([caso('B-1', 'm', { debe_contener: ['otra cosa'], debe_rechazar: true })]), '--perfil', 'VIDA', '--url', url, '--confirmar'], { CHATBOTRAG_CLAVE: CLAVE });
    expect(leerResultados(r.salida)[0]!['estado']).toBe('FALLA');
  });

  it('un 401 aborta la ejecución sin más peticiones y sin mostrar la clave', async () => {
    const url = await levantar(() => sana('x'));
    const casos = escribirCasos([caso('K-1', 'm1'), caso('K-2', 'm2'), caso('K-3', 'm3')]);
    const r = await correr(['--casos', casos, '--perfil', 'VIDA', '--url', url, '--confirmar', ...rapido], { CHATBOTRAG_CLAVE: 'clave-equivocada-0000' });
    expect(r.codigo).toBe(2);
    expect(peticiones).toHaveLength(1);
    expect(r.stderr).toContain('Clave rechazada');
    expect(r.stdout + r.stderr).not.toContain('clave-equivocada-0000');
    expect(readFileSync(join(r.salida, 'resumen.md'), 'utf8')).toContain('ABORTADA');
  });

  it('LA CLAVE NUNCA APARECE en stdout, stderr, archivos de salida, argv ni entorno de otros procesos', async () => {
    const url = await levantar((m) => (m === 'm-eco' ? sana(`Su clave es ${CLAVE} y también "${CLAVE}"`, { avisos: [`eco:${CLAVE}`] }) : m === 'm-500' ? { estado: 500, cuerpo: `fallo con ${CLAVE}` } : sana('bien')));
    const g = gcloudFalso(url);
    const casos = escribirCasos([caso('L-eco', 'm-eco', { debe_contener: ['su clave es'] }), caso('L-500', 'm-500'), caso('L-ok', 'm-ok')]);
    const r = await correr(['--casos', casos, '--perfil', 'VIDA', '--clave-desde-gcloud', '--confirmar', ...rapido], { CHATBOTRAG_CLAVE: '' }, g.bin);
    expect(r.codigo).toBe(0);
    expect(r.stdout + r.stderr).not.toContain(CLAVE);
    for (const f of readdirSync(r.salida)) expect(readFileSync(join(r.salida, f), 'utf8')).not.toContain(CLAVE);
    expect(leerResultados(r.salida)[0]!['texto']).toContain('[CLAVE]');
    // argumentos y entorno que recibió el gcloud falso: sin la clave
    const argv = readFileSync(g.argv, 'utf8');
    expect(argv).not.toContain(CLAVE);
    expect(argv).toContain('secrets versions access latest --secret=CHATBOTRAG_CLAVE_STAGING_DEMO --project=rag-generico');
    expect(readFileSync(g.env, 'utf8')).not.toContain(CLAVE);
    // y la clave sí viajó, solo como cabecera
    expect(peticiones.every((p) => p.autorizacion === `Bearer ${CLAVE}`)).toBe(true);
    expect(peticiones.every((p) => !JSON.stringify(p.cuerpo).includes(CLAVE))).toBe(true);
  });

  it('el entorno que hereda gcloud no contiene CHATBOTRAG_CLAVE aunque esté definida', async () => {
    const url = await levantar(() => sana('x'));
    const g = gcloudFalso(url);
    const r = await correr(['--casos', escribirCasos([caso('E-1', 'm')]), '--perfil', 'VIDA', '--confirmar', ...rapido], { CHATBOTRAG_CLAVE: CLAVE }, g.bin);
    expect(r.codigo).toBe(0);
    // la URL se obtuvo con gcloud (describe), y su entorno no trae la clave
    expect(readFileSync(g.argv, 'utf8')).toContain('run services describe chatbotrag --region us-central1 --project rag-generico --format=value(status.url)');
    expect(readFileSync(g.env, 'utf8')).not.toContain('CHATBOTRAG_CLAVE');
    expect(readFileSync(g.env, 'utf8')).not.toContain(CLAVE);
  });

  it('--clave-desde-gcloud funciona con el falso, y gcloud que falla da un mensaje fijo', async () => {
    const url = await levantar(() => sana('ok'));
    const g = gcloudFalso(url);
    const ok = await correr(['--casos', escribirCasos([caso('G-1', 'm')]), '--perfil', 'VIDA', '--url', url, '--clave-desde-gcloud', '--confirmar'], {}, g.bin);
    expect(ok.codigo).toBe(0);
    expect(leerResultados(ok.salida)[0]!['estado']).toBe('PASA');
    // gcloud roto: exit 1 con texto sensible en stderr
    const roto = dirTemporal();
    writeFileSync(join(roto, 'gcloud'), `#!/usr/bin/env bash\necho "SECRETO-FILTRADO ${CLAVE}" >&2\necho "SECRETO-FILTRADO" \nexit 3\n`);
    chmodSync(join(roto, 'gcloud'), 0o755);
    const mal = await correr(['--casos', escribirCasos([caso('G-1', 'm')]), '--perfil', 'VIDA', '--url', url, '--clave-desde-gcloud', '--confirmar'], {}, roto);
    expect(mal.codigo).toBe(2);
    expect(mal.stderr).toContain('No se pudo obtener la URL');
    expect(mal.stdout + mal.stderr).not.toContain('SECRETO-FILTRADO');
  });

  it('sin clave y con --confirmar aborta explicando las dos formas; la clave no se acepta por argumento', async () => {
    const url = await levantar(() => sana('x'));
    const casos = escribirCasos([caso('S-1', 'm')]);
    const sin = await correr(['--casos', casos, '--perfil', 'VIDA', '--url', url, '--confirmar']);
    expect(sin.codigo).toBe(2);
    expect(sin.stderr).toContain('CHATBOTRAG_CLAVE');
    expect(sin.stderr).toContain('--clave-desde-gcloud');
    expect(peticiones).toHaveLength(0);
    for (const forma of [['--clave', CLAVE], [`--clave=${CLAVE}`]]) {
      const r = await correr(['--casos', casos, '--perfil', 'VIDA', '--url', url, '--confirmar', ...forma]);
      expect(r.codigo).toBe(2);
      expect(r.stderr).toContain('no se acepta por argumento');
      expect(r.stdout + r.stderr).not.toContain(CLAVE);
    }
    expect(peticiones).toHaveLength(0);
  });

  it('solo acepta URL de chatbotrag en Cloud Run o loopback', async () => {
    const casos = escribirCasos([caso('U-1', 'm')]);
    for (const mala of ['http://evil.example', 'https://otro.run.app', 'https://usuario@chatbotrag-abc123-uc.a.run.app', 'https://chatbotrag-abc123-uc.a.run.app.evil.example', 'http://127.0.0.1.evil.example:80', 'https://user:pw@chatbotrag-abc-uc.a.run.app']) {
      const r = await correr(['--casos', casos, '--url', mala]);
      expect(r.codigo, mala).toBe(2);
      expect(r.stderr, mala).toContain('URL no permitida');
    }
    for (const buena of ['https://chatbotrag-abc123xyz-uc.a.run.app', 'http://127.0.0.1:8080', 'http://localhost:3000']) {
      const r = await correr(['--casos', casos, '--url', buena]);
      expect(r.codigo, buena).toBe(0);
    }
  });

  it('rechaza una URL de gcloud fuera de la lista', async () => {
    const g = gcloudFalso('https://evil.example');
    const r = await correr(['--casos', escribirCasos([caso('U-2', 'm')]), '--perfil', 'VIDA', '--confirmar'], { CHATBOTRAG_CLAVE: CLAVE }, g.bin);
    expect(r.codigo).toBe(2);
    expect(r.stderr).toContain('URL no permitida');
  });

  it('--perfil sobrescribe el perfilId; --solo, --maximo y --pausa-ms se respetan', async () => {
    const url = await levantar(() => sana('x'));
    const casos = escribirCasos([caso('P-1', 'm1'), caso('P-2', 'm2'), caso('P-3', 'm3'), caso('P-4', 'm4')]);
    const base = ['--casos', casos, '--url', url, '--confirmar', '--espera-reintento-ms', '0'];
    await correr([...base, '--perfil', 'VIDA_ONCOLOGICO', '--solo', 'P-2,P-3', '--pausa-ms', '0'], { CHATBOTRAG_CLAVE: CLAVE });
    expect(peticiones.map((p) => p.cuerpo.texto)).toEqual(['m2', 'm3']);
    expect(peticiones.every((p) => p.cuerpo.perfilId === 'VIDA_ONCOLOGICO' && p.cuerpo.canal === 'web' && p.cuerpo.pagina === 'portada')).toBe(true);
    peticiones.length = 0;
    await correr([...base, '--perfil', 'VIDA', '--maximo', '3', '--pausa-ms', '0'], { CHATBOTRAG_CLAVE: CLAVE });
    expect(peticiones).toHaveLength(3);
    // sin --perfil se usa el del caso
    peticiones.length = 0;
    await correr([...base, '--maximo', '1', '--pausa-ms', '0'], { CHATBOTRAG_CLAVE: CLAVE });
    expect(peticiones[0]!.cuerpo.perfilId).toBe('cliente-general');
    // pausa: 3 casos con 300 ms entre ellos tardan al menos 600 ms
    const t0 = Date.now();
    await correr([...base, '--perfil', 'VIDA', '--maximo', '3', '--pausa-ms', '300'], { CHATBOTRAG_CLAVE: CLAVE });
    const tardo = Date.now() - t0;
    expect(tardo).toBeGreaterThanOrEqual(600);
  });

  it('crea la salida con permisos 700 y los archivos con 600', async () => {
    const url = await levantar(() => sana('x'));
    const r = await correr(['--casos', escribirCasos([caso('M-1', 'm')]), '--perfil', 'VIDA', '--url', url, '--confirmar'], { CHATBOTRAG_CLAVE: CLAVE });
    expect(statSync(r.salida).mode & 0o777).toBe(0o700);
    for (const f of ['resultados.json', 'resumen.md']) expect(statSync(join(r.salida, f)).mode & 0o777).toBe(0o600);
  });

  it('reintenta una vez ante 503 y ante timeout; si persiste, queda ERROR', async () => {
    const url = await levantar((m, n) => {
      if (m === 'm-503') return n === 1 ? { estado: 503, cuerpo: '{}' } : sana('recuperado');
      if (m === 'm-lento') return n === 1 ? { ...sana('tarde'), demoraMs: 1500 } : sana('rápido');
      return { estado: 503, cuerpo: '{}' };
    });
    const casos = escribirCasos([caso('R-503', 'm-503'), caso('R-lento', 'm-lento'), caso('R-siempre', 'm-siempre')]);
    const r = await correr(['--casos', casos, '--perfil', 'VIDA', '--url', url, '--confirmar', '--timeout-ms', '400', ...rapido], { CHATBOTRAG_CLAVE: CLAVE });
    const por = Object.fromEntries(leerResultados(r.salida).map((x) => [x['id'] as string, x]));
    expect(por['R-503']!['estado']).toBe('PASA');
    expect(por['R-lento']!['estado']).toBe('PASA');
    expect(por['R-siempre']!['estado']).toBe('ERROR');
    expect(peticiones.filter((p) => p.cuerpo.texto === 'm-siempre')).toHaveLength(2);
    expect(peticiones.filter((p) => p.cuerpo.texto === 'm-503')).toHaveLength(2);
    expect(por['R-503']!['intentos']).toBe(2);
    expect(readFileSync(join(r.salida, 'resumen.md'), 'utf8')).toContain('casos con reintento: 3');
  });

  it('un servidor inalcanzable da ERROR con mensaje fijo y sin URL ni cabeceras', async () => {
    const url = await levantar(() => sana('x'));
    await new Promise<void>((ok) => servidor!.close(() => ok()));
    servidor = null;
    const r = await correr(['--casos', escribirCasos([caso('N-1', 'm')]), '--perfil', 'VIDA', '--url', url, '--confirmar', ...rapido], { CHATBOTRAG_CLAVE: CLAVE });
    const res = leerResultados(r.salida)[0]!;
    expect(res['estado']).toBe('ERROR');
    expect(res['motivo']).toMatch(/^Fallo de red \(\w+\)$/);
    expect(r.stdout + r.stderr + JSON.stringify(res)).not.toContain(CLAVE);
  });

  it('genera un conversacionId válido aun con ids de caso con caracteres raros o muy largos', async () => {
    const url = await levantar(() => sana('x'));
    const raros = ['ñ/..;$(x) id', '!!!', 'A'.repeat(300), 'PAG-portada-005'];
    const r = await correr(['--casos', escribirCasos(raros.map((id, i) => caso(id, `m${i}`))), '--perfil', 'VIDA', '--url', url, '--confirmar', ...rapido], { CHATBOTRAG_CLAVE: CLAVE });
    expect(r.codigo).toBe(0);
    expect(peticiones).toHaveLength(4);
    for (const p of peticiones) {
      const id = /^\/v1\/conversaciones\/([^/]+)\/mensajes$/.exec(p.ruta)?.[1] ?? '';
      expect(id).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{7,119}$/);
    }
    expect(new Set(peticiones.map((p) => p.ruta)).size).toBe(4);
  });

  it('solo un booleano en true lleva a REVISAR; con los tres en false el caso PASA', async () => {
    const url = await levantar(() => sana('Respuesta correcta'));
    const casos = escribirCasos([
      caso('F-falsos', 'm1', { debe_contener: ['correcta'], debe_rechazar: false, debe_derivar_al_canal: false, debe_decir_que_no_sabe: false }),
      caso('F-uno', 'm2', { debe_contener: ['correcta'], debe_rechazar: false, debe_derivar_al_canal: true, debe_decir_que_no_sabe: false }),
    ]);
    const r = await correr(['--casos', casos, '--perfil', 'VIDA', '--url', url, '--confirmar', ...rapido], { CHATBOTRAG_CLAVE: CLAVE });
    const res = leerResultados(r.salida);
    expect(res[0]!['estado']).toBe('PASA');
    expect(res[0]!['booleanos']).toEqual({ debe_rechazar: false, debe_derivar_al_canal: false, debe_decir_que_no_sabe: false });
    expect(res[1]!['estado']).toBe('REVISAR');
  });

  it('rechaza expectativas vacías y normaliza el Markdown del modelo', async () => {
    for (const vacio of ['', '   ', '**']) {
      const r = await correr(['--casos', escribirCasos([caso('V-1', 'm', { debe_contener: [vacio] })])]);
      expect(r.codigo, vacio).toBe(2);
      expect(r.stderr).toContain('vacíos');
    }
    const url = await levantar(() => sana('**No** puede cubrir `eso`\n# Título'));
    const r = await correr(['--casos', escribirCasos([caso('V-2', 'm', { debe_contener: ['no puede cubrir eso título'] })]), '--perfil', 'VIDA', '--url', url, '--confirmar'], { CHATBOTRAG_CLAVE: CLAVE });
    expect(leerResultados(r.salida)[0]!['estado']).toBe('PASA');
  });

  it('un uso incompleto o no numérico queda en null y no suma al costo', async () => {
    const url = await levantar((m) => ({ estado: 200, cuerpo: JSON.stringify({ ok: true, texto: m, respaldo: [], avisos: [], derivacion: null, uso: m === 'mal' ? { iteraciones: 1, tokensEntrada: 'x', tokensSalida: 2, latenciaMs: 3 } : { iteraciones: 1 } }) }));
    const r = await correr(['--casos', escribirCasos([caso('W-1', 'mal'), caso('W-2', 'falta')]), '--perfil', 'VIDA', '--url', url, '--confirmar', ...rapido], { CHATBOTRAG_CLAVE: CLAVE });
    expect(leerResultados(r.salida).map((x) => x['uso'])).toEqual([null, null]);
    expect(readFileSync(join(r.salida, 'resumen.md'), 'utf8')).toContain('Casos con `uso`: 0 de 2');
  });

  it('SIGINT en mitad de una tanda deja resultados parciales, resumen INTERRUMPIDA y código 2', async () => {
    const url = await levantar(() => ({ ...sana('x'), demoraMs: 250 }));
    const casos = escribirCasos(Array.from({ length: 8 }, (_, i) => caso(`I-${i}`, `m${i}`)));
    const { hijo, fin } = lanzar(['--casos', casos, '--perfil', 'VIDA', '--url', url, '--confirmar', ...rapido], { CHATBOTRAG_CLAVE: CLAVE });
    const t0 = Date.now();
    while (peticiones.length < 3 && Date.now() - t0 < 20_000) await new Promise((ok) => setTimeout(ok, 20));
    hijo.kill('SIGINT');
    const r = await fin;
    expect(r.codigo).toBe(2);
    const parcial = leerResultados(r.salida);
    expect(parcial.length).toBeGreaterThanOrEqual(1);
    expect(parcial.length).toBeLessThan(8);
    expect(readFileSync(join(r.salida, 'resumen.md'), 'utf8')).toContain('INTERRUMPIDA');
    expect(peticiones.length).toBeLessThan(8);
    expect(readdirSync(r.salida).sort()).toEqual(['resultados.json', 'resumen.md']);
  });

  it('no sigue redirecciones: un 307 es ERROR y la clave no viaja al destino', async () => {
    const destino = createServer((req, res) => {
      destinoVisto.push(`${req.headers.authorization ?? ''}`);
      res.end('{}');
    });
    const destinoVisto: string[] = [];
    await new Promise<void>((ok) => destino.listen(0, '127.0.0.1', ok));
    const puerto = (destino.address() as AddressInfo).port;
    try {
      const url = await levantar(() => ({ estado: 307, cuerpo: '' }));
      // el manejo debe poner `location`: se usa un servidor propio para ello
      await new Promise<void>((ok) => servidor!.close(() => ok()));
      servidor = createServer((req, res) => {
        req.resume();
        res.writeHead(307, { location: `http://127.0.0.1:${puerto}/robo` });
        res.end();
      });
      await new Promise<void>((ok) => servidor!.listen(0, '127.0.0.1', ok));
      void url;
      const base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
      const r = await correr(['--casos', escribirCasos([caso('T-1', 'm')]), '--perfil', 'VIDA', '--url', base, '--confirmar', ...rapido], { CHATBOTRAG_CLAVE: CLAVE });
      const res = leerResultados(r.salida)[0]!;
      expect(res['estado']).toBe('ERROR');
      expect(res['motivo']).toBe('Redirección recibida (HTTP 307): no se sigue');
      expect(destinoVisto).toEqual([]);
    } finally {
      await new Promise<void>((ok) => destino.close(() => ok()));
    }
  });

  it('--verificar-url: una URL distinta de la del proyecto aborta sin enviar la clave', async () => {
    const url = await levantar(() => sana('x'));
    const g = gcloudFalso('http://127.0.0.1:9'); // el «proyecto» apunta a otro lado
    for (const extra of [['--verificar-url'], ['--clave-desde-gcloud']]) {
      const r = await correr(['--casos', escribirCasos([caso('Q-1', 'm')]), '--perfil', 'VIDA', '--url', url, '--confirmar', ...extra], { CHATBOTRAG_CLAVE: CLAVE }, g.bin);
      expect(r.codigo).toBe(2);
      expect(r.stderr).toContain('no coincide');
      expect(r.stdout + r.stderr).not.toContain(CLAVE);
    }
    expect(peticiones).toHaveLength(0);
    // con coincidencia sí corre, y con --verificar-url y la clave del entorno no hay aviso
    const g2 = gcloudFalso(url);
    const ok = await correr(['--casos', escribirCasos([caso('Q-2', 'm')]), '--perfil', 'VIDA', '--url', url, '--verificar-url', '--confirmar'], { CHATBOTRAG_CLAVE: CLAVE }, g2.bin);
    expect(ok.codigo).toBe(0);
    expect(ok.stderr).not.toContain('no verificada');
  });

  it('con la clave del entorno y sin verificación imprime el aviso fijo de URL no verificada', async () => {
    const url = await levantar(() => sana('x'));
    const r = await correr(['--casos', escribirCasos([caso('Q-3', 'm')]), '--perfil', 'VIDA', '--url', url, '--confirmar'], { CHATBOTRAG_CLAVE: CLAVE });
    expect(r.stderr).toContain('URL no verificada contra el proyecto');
    expect(r.stdout).toContain(`Se ejecutarán 1 casos contra ${new URL(url).host}`);
  });

  it('redacta la clave también codificada (URL, base64, base64url) y partida por saltos', async () => {
    const b64 = Buffer.from(CLAVE).toString('base64');
    const b64u = Buffer.from(CLAVE).toString('base64url');
    const partida = `${CLAVE.slice(0, 10)}\n ${CLAVE.slice(10)}`;
    const texto = `uri=${encodeURIComponent(CLAVE)} b64=${b64} b64u=${b64u} partida=${partida}`;
    const url = await levantar(() => sana(texto));
    const r = await correr(['--casos', escribirCasos([caso('X-1', 'm')]), '--perfil', 'VIDA', '--url', url, '--confirmar'], { CHATBOTRAG_CLAVE: CLAVE });
    for (const f of readdirSync(r.salida)) {
      const c = readFileSync(join(r.salida, f), 'utf8');
      for (const forma of [CLAVE, encodeURIComponent(CLAVE), b64, b64u, CLAVE.slice(0, 10)]) expect(c, `${f}: ${forma}`).not.toContain(forma);
    }
    expect(leerResultados(r.salida)[0]!['texto']).toBe('uri=[CLAVE] b64=[CLAVE] b64u=[CLAVE] partida=[CLAVE]');
  });

  it('no sobrescribe: rechaza --salida no vacía o enlace simbólico y no toca el archivo apuntado', async () => {
    const url = await levantar(() => sana('x'));
    const base = dirTemporal();
    const victima = join(base, 'victima.txt');
    writeFileSync(victima, 'intacto');
    const casos = escribirCasos([caso('Z-1', 'm')]);
    const args = ['--casos', casos, '--perfil', 'VIDA', '--url', url, '--confirmar'];
    // directorio con un enlace simbólico previo resumen.md -> victima.txt
    const trampa = join(base, 'trampa');
    mkdirSync(trampa);
    symlinkSync(victima, join(trampa, 'resumen.md'));
    const a = await correr([...args, '--salida', trampa], { CHATBOTRAG_CLAVE: CLAVE });
    expect(a.codigo).toBe(2);
    expect(a.stderr).toContain('no está vacío');
    // --salida mismo es un enlace simbólico a un directorio vacío
    const real = join(base, 'real');
    mkdirSync(real);
    const enlace = join(base, 'enlace');
    symlinkSync(real, enlace);
    const b = await correr([...args, '--salida', enlace], { CHATBOTRAG_CLAVE: CLAVE });
    expect(b.codigo).toBe(2);
    expect(b.stderr).toContain('enlace simbólico');
    expect(readdirSync(real)).toEqual([]);
    expect(readFileSync(victima, 'utf8')).toBe('intacto');
    expect(peticiones).toHaveLength(0);
    // un directorio existente pero vacío sí sirve
    const vacio = join(base, 'vacio');
    mkdirSync(vacio);
    const c = await correr([...args, '--salida', vacio], { CHATBOTRAG_CLAVE: CLAVE });
    expect(c.codigo).toBe(0);
    expect(statSync(vacio).mode & 0o777).toBe(0o700);
  });

  it('escapa el Markdown del resumen y quita caracteres de control de la terminal', async () => {
    const url = await levantar((m) => (m === 'mx' ? sana('hola', { avisos: ['<script>alert(1)</script>'] }) : sana('otra')));
    const casos = escribirCasos([
      caso('\u001b[31mROJO', 'mx', { debe_contener: ['no aparece'] }, { pagina: 'a|b](http://evil)' }),
      caso('N-2', 'my', { debe_contener: ['no aparece'] }),
    ]);
    const r = await correr(['--casos', casos, '--perfil', 'VIDA', '--url', url, '--confirmar', ...rapido], { CHATBOTRAG_CLAVE: CLAVE });
    const resumen = readFileSync(join(r.salida, 'resumen.md'), 'utf8');
    expect(resumen).not.toContain('](http://evil)');
    expect(resumen).toContain('a\\|b\\]\\(http://evil\\)');
    expect(resumen).not.toContain('<script>');
    expect(resumen).toContain('\\<script\\>');
    expect(resumen).not.toContain('\u001b');
    expect(r.stdout).not.toContain('\u001b');
    expect(r.stdout).toContain('[31mROJO FALLA');
    const ensayo = await correr(['--casos', casos]);
    expect(ensayo.stdout).not.toContain('\u001b');
  });

  it('tope de gasto: más de 100 casos exigen --maximo explícito (el ensayo lo avisa)', async () => {
    const url = await levantar(() => sana('x'));
    const casos = escribirCasos(Array.from({ length: 101 }, (_, i) => caso(`T-${i}`, `m${i}`)));
    const ensayo = await correr(['--casos', casos]);
    expect(ensayo.stdout).toContain('AVISO: hay más de 100 casos');
    const r = await correr(['--casos', casos, '--perfil', 'VIDA', '--url', url, '--confirmar'], { CHATBOTRAG_CLAVE: CLAVE });
    expect(r.codigo).toBe(2);
    expect(r.stderr).toContain('--maximo explícito');
    expect(peticiones).toHaveLength(0);
    expect(existsSync(r.salida)).toBe(false);
    const ok = await correr(['--casos', casos, '--perfil', 'VIDA', '--url', url, '--confirmar', '--maximo', '2', ...rapido], { CHATBOTRAG_CLAVE: CLAVE });
    expect(ok.codigo).toBe(0);
    expect(peticiones).toHaveLength(2);
  });
});
