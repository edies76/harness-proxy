# harness-proxy

Proxy local unificado que da una API compatible con OpenAI y Anthropic para usar varios providers de IA (Codex, OpenCode Free, Grok, Kiro CLI, Laxgate, SandBase, SubQ y XPL) desde cualquier harness, todo en un solo proceso en el puerto `3090`.
Incluye una interfaz grafica de escritorio para ver la RAM, prender o apagar providers y modelos, y probar cada modelo con un clic.

## Inicio rapido (3 pasos)

1. **Requisitos:** [Node.js](https://nodejs.org) 18 o mas nuevo. No hace falta `npm install`: el proxy no tiene dependencias. Pensado para Windows.
2. **Descargar:**
   ```bash
   git clone https://github.com/edies76/harness-proxy.git
   cd harness-proxy
   ```
   O usa el boton **Code → Download ZIP** en GitHub y descomprime la carpeta.
3. **Ejecutar:**
   - **Windows:** doble clic en `Iniciar Proxy.bat`. Arranca el proxy en segundo plano y abre la interfaz en una ventana de app.
   - **O desde la terminal:** `npm start` y abre `http://127.0.0.1:3090/__ui` en el navegador.

## Que trae la interfaz (`/__ui`)

- **RAM en vivo** del proxy y de sus procesos hijos.
- **Liberar RAM:** apaga los procesos locales (`codex-proxy` en `:8787` y `opencode serve` en `:4096`); se vuelven a arrancar solos cuando un cliente los necesita.
- **Apagar:** detiene todo el proxy.
- **Switches por provider y por modelo**, con interruptores maestros. Lo que apagues responde `503` y se oculta de `/models`. El estado se guarda en `proxy-state.json`, que es local y no se sube al repo.
- **Probar** en cada modelo: manda una peticion real y muestra el codigo HTTP, la latencia y la respuesta.

## Providers

Cada provider tiene su propia ruta. En tu cliente usa la base URL `http://127.0.0.1:3090` + la ruta del provider, y cualquier valor como API key (salvo que se indique otra cosa).

| Provider | Ruta | Que necesita |
| --- | --- | --- |
| Codex | `/codex/v1` | `codex-proxy` instalado en `~/.codex-proxy-venv` (codigo en `~/.codex-proxy-src`) y su llave local en `~/.codex-proxy-data/client-key.txt`. El proxy lo arranca solo. `/v1` sin prefijo tambien va a Codex. |
| OpenCode Free | `/opencode-free/v1` | El CLI de OpenCode (`npm i -g opencode-ai`). El proxy arranca `opencode serve` en `:4096` cuando hace falta. |
| Grok | `/grok/v1` | El forwarder OAuth local de Grok corriendo en `127.0.0.1:4208` y su clave interna en `~/.codex/codex-router/internal-secret` (o la ruta en `GROK_INTERNAL_SECRET_FILE`). |
| Kiro CLI | `/kiro/v1` | Kiro CLI instalado (`%LOCALAPPDATA%\Kiro-Cli\kiro-cli.exe`) con sesion iniciada mediante `kiro-cli login`. |
| Laxgate | `/laxgate/v1` | `LAXGATE_API_KEY` o el archivo `~/.config/laxgate/api-key`. |
| SandBase | `/sandbase/v1` | `SANDBASE_API_KEY` o el archivo `~/.config/sandbase/api-key`. |
| SubQ | `/subq/v1` | `SUBQ_API_KEY`, `SUBQUADRATIC_API_KEY` o el archivo `~/.config/subq/api-key`. |
| XPL (Experiential Labs) | `/xpl/v1` | `XPL_API_KEY`, `EXPLABS_API_KEY`, el archivo `~/.config/experientiallabs/api-key` o `XPL_API_KEY` en `~/.dsh/.credentials.yaml`. |

Si a un provider remoto le falta la llave, sus peticiones responden `503` con el aviso de que la llave no esta configurada. Las variables opcionales estan en `.env.example`. El proxy no carga archivos `.env` solo: define las variables en tu entorno.

## Seguridad

- El proxy solo escucha en tu PC (`127.0.0.1`). No lo expongas a internet.
- Las llaves se leen de variables de entorno o de archivos en tu carpeta de usuario. Nunca se guardan en el repo, y `.gitignore` excluye `.env`, archivos de llaves, logs, respaldos y `proxy-state.json`.

## Version anterior

`server.js` sigue incluido como version anterior de un solo provider (OpenCode Free) y se ejecuta con `npm run start:legacy`.

## Licencia

MIT
