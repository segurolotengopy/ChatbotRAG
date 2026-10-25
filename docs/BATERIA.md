# Batería de casos contra el servicio

`scripts/ejecutar-bateria.mts` ejecuta una lista JSON de casos de SeguroLoTengo
(`{id, pagina, perfilId, mensaje, expectativa, tipo}`) contra el servicio, una conversación nueva por
caso, y deja resultados para revisar. El archivo de casos no vive en el repositorio: se pasa por `--casos`.

## 1. Ensayo (sin gasto, sin red, sin clave)

```bash
node --import tsx scripts/ejecutar-bateria.mts --casos <casos.json> --perfil VIDA_ONCOLOGICO --salida <dir>
```

Valida el archivo y muestra cuántos casos hay por página y por tipo. No hace peticiones, no llama a
`gcloud` y no lee la clave. Los casos traen `cliente-general`, que no existe en la configuración:
`--perfil` sobrescribe el `perfilId` de todos (válidos: `VIDA_ONCOLOGICO`, `VIDA`,
`ACCIDENTES_PERSONALES`, `RESPONSABILIDAD_CIVIL`).

## 2. Ejecución (gasto: cada caso llama al modelo)

Solo con la confirmación de la persona que autoriza el gasto, se añade `--confirmar`:

```bash
node --import tsx scripts/ejecutar-bateria.mts --casos <casos.json> --perfil VIDA_ONCOLOGICO \
  --salida <dir> --clave-desde-gcloud --confirmar
```

Opciones: `--url` (si falta, se consulta a gcloud), `--solo ID1,ID2`, `--maximo N`, `--pausa-ms 500`,
`--timeout-ms 60000`, `--espera-reintento-ms 3000`. Solo se aceptan URL
`https://chatbotrag-<hash>-<región>.a.run.app` o loopback.

La clave sale de `CHATBOTRAG_CLAVE` o, con `--clave-desde-gcloud`, de Secret Manager (secreto
`CHATBOTRAG_CLAVE_STAGING_DEMO`). Vive solo en memoria y viaja solo como `Authorization: Bearer`.
Un 401/403 aborta la ejecución de inmediato.

**Regla: la clave nunca pasa por el chat, ni por mensajes entre sesiones, ni por argumentos de línea de
comandos.** Tampoco se escribe en disco; toda cadena impresa o guardada se redacta como `[CLAVE]`.

## 3. Estados

| Estado | Significado |
|---|---|
| `PASA` | Todas las `debe_contener` presentes, ninguna `no_debe_contener`, y ningún booleano de la expectativa en `true` (uno en `false` se guarda pero no cambia el estado). |
| `FALLA` | Falta alguna `debe_contener` o aparece alguna `no_debe_contener` (se listan). |
| `REVISAR` | Las comprobaciones automáticas pasan, pero el caso trae en `true` `debe_rechazar`, `debe_derivar_al_canal` o `debe_decir_que_no_sabe`: no se califican con heurística. Se registran indicios (avisos, derivación, respaldo vacío y una pista rotulada de texto). Lo decide una persona. |
| `ERROR` | Sin respuesta utilizable (red, timeout tras un reintento, HTTP distinto de 200, no JSON, `ok:false`). |

La comparación normaliza (NFKC, minúsculas, sin tildes, sin `*`, `_`, `` ` `` ni `#` del Markdown del
modelo, espacios colapsados) y es por subcadena: no verifica calidad semántica. Las cadenas vacías en
`debe_contener` o `no_debe_contener` se rechazan al validar el archivo.

## 4. Seguridad de la ejecución

- `--clave-desde-gcloud` activa `--verificar-url`: la URL se resuelve con `gcloud run services describe` y,
  si se pasó `--url`, debe coincidir; si no, se aborta antes de leer la clave. Con la clave del entorno y
  sin verificación se imprime «URL no verificada contra el proyecto». La lista de URL permitidas sigue
  siendo la barrera estructural.
- No se siguen redirecciones (cualquier 3xx es ERROR): la clave no puede viajar a otro destino.
- `--salida` debe no existir o estar vacío y no ser un enlace simbólico; los archivos se crean con O_EXCL.
- `--maximo` vale 100 por omisión; para más casos hay que indicarlo. Con `--confirmar` se imprime
  «Se ejecutarán N casos contra <host>» antes de empezar.
- `redactar()` cubre la clave literal, escapada para JSON, con encodeURIComponent, en base64, base64url y
  partida por espacios o saltos. No cubre hex, fragmentos parciales ni otras transformaciones.

## 5. Costo, reintentos y códigos de salida

Cada caso guarda `uso` (iteraciones, tokens de entrada y de salida, latencia del servidor) e `intentos`;
el resumen suma tokens por estado, tipo y página y cuenta los casos con reintento. **Un reintento tras
timeout puede cobrar dos veces**: el servicio pudo llamar al modelo antes de que el cliente se rindiera.
Los tokens son los que informa el servicio, no la factura de Vertex.

`resultados.json` se reescribe de forma atómica tras cada caso. Salida: `0` si la ejecución terminó
(aunque haya FALLA o ERROR); `2` ante error de uso, clave rechazada, SIGINT/SIGTERM o error inesperado
(en los tres últimos quedan resultados parciales y el resumen lo indica: ABORTADA, INTERRUMPIDA o CORTADA).

## 6. Resultados

Se recomienda `--salida resultados-bateria/<fecha>` (ruta ignorada por git; no es obligatoria).
En `--salida` (directorio 700, archivos 600): `resultados.json` (por caso, con el texto ya redactado) y
`resumen.md` (totales por estado, tipo y página; FALLA y ERROR con su porqué; avisos frecuentes;
todas las compuertas de salida del núcleo, `monto_sin_respaldo`, `sin_respaldo` y el total `entrada:*`; costo en tokens; latencia p50/p95 del servidor y del cliente). Los
resultados contienen texto de respuestas del asistente: no los publique en el repositorio.
