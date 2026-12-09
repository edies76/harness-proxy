# opencode-free-proxy

Un proxy local chiquito que te da una API compatible con OpenAI para usar los modelos **gratis** de OpenCode Zen (como `muse-ember-1.1-free`) desde cualquier cliente: Claude Code, Cline, Continue, Dsh, Zcode, tu propio script, lo que sea.

Por dentro levanta `opencode serve`, el cliente oficial de OpenCode, y le pasa tus mensajes. No usa llaves de pago ni suscripcion.

## requisitos

- [Node.js](https://nodejs.org) 18 o mas nuevo
- el CLI de OpenCode: `npm i -g opencode-ai`

## instalar y correr

```bash
git clone https://github.com/edies76/opencode-free-proxy.git
cd opencode-free-proxy
npm start
```

No hay dependencias que instalar, solo `npm start`. Vas a ver algo como:

```
opencode-free-proxy escuchando en http://127.0.0.1:3090/v1
```

## configurar tu cliente

| ajuste | valor |
| --- | --- |
| base URL | `http://localhost:3090/v1` |
| API key | cualquiera (ej. `x`) |
| modelo | `muse-ember-1.1-free` |

**curl**

```bash
curl http://localhost:3090/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer x" \
  -d '{"model":"muse-ember-1.1-free","messages":[{"role":"user","content":"hola"}]}'
```

**Cline** (VS Code): Settings > API Provider: *OpenAI Compatible* > Base URL `http://localhost:3090/v1` > API Key `x` > Model ID `muse-ember-1.1-free`.

**Continue**: en `config.yaml`

```yaml
models:
  - name: Ember 1.1 (opencode free)
    provider: openai
    model: muse-ember-1.1-free
    apiBase: http://localhost:3090/v1
    apiKey: x
```

## modelos

`GET http://localhost:3090/v1/models` te lista los gratis conocidos: `muse-ember-1.1-free`, `big-pickle`, `deepseek-v4.1-flash-free`, `mimo-v2.6-flash-free`, y otros.

## opciones

| variable | default | que hace |
| --- | --- | --- |
| `PORT` | `3090` | puerto del proxy |
| `OPENCODE_PORT` | `4096` | puerto de `opencode serve` |
| `OPENCODE_BIN` | se busca solo | ruta al ejecutable de opencode |
| `IDLE_MINUTES` | `10` | apaga `opencode serve` tras ese tiempo sin uso (`0` = nunca) |

Ejemplo en Windows (PowerShell): `$env:PORT=3091; npm start`

## streaming y tools

- `stream: true` funciona, pero la respuesta llega completa de una vez (opencode responde todo junto y el proxy lo manda en formato SSE).
- las tools (function calling) van emuladas por prompt, asi que pueden fallar con modelos chiquitos.

## ojo

- el uso gratis de OpenCode Zen es limitado por IP por dia y se reinicia a las 00:00 UTC (7 pm hora Colombia). cuando se acaba, el proxy responde `429`.
- el uso esta sujeto a los [terminos de OpenCode](https://opencode.ai/docs/).
- el proxy solo escucha en tu PC (`127.0.0.1`), no lo expongas a internet.

## licencia

MIT
