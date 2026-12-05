# Koda para Alexa

Skill de Alexa (uso personal, en modo desarrollo) que busca en YouTube Music y
reproduce el audio en un Echo, sin Bluetooth. Usa las mismas llamadas a
YouTube que la app Koda.

- `src/index.mjs`: la skill (`POST /alexa`) y el proxy de audio (`GET /s/<id>.m4a`).
- `src/youtube.mjs`: búsqueda, radio y obtención del audio.
- `src/alexa-verify.mjs`: comprueba que cada petición viene de Alexa.
- `src/server.mjs`: para ejecutarlo en un ordenador o TV Box de casa.
- `skill-package/interactionModels/custom/`: el modelo de voz (es-ES, es-MX, es-US).

## Limitación importante

YouTube rechaza el audio pedido desde servidores en la nube ("Sign in to
confirm you're not a bot"). Probado en diciembre de 2026 desde Neon Functions
(AWS us-east-1) con los clientes visionOS, ANDROID_VR e iOS: los tres
rechazados. La búsqueda y la radio sí funcionan desde la nube.

Por eso el servidor tiene que ejecutarse **en tu red de casa** (un PC, un
portátil o un TV Box Android con Termux) y exponerse con un túnel HTTPS.

## Ejecutarlo en casa

Requisitos: Node.js 20 o superior y `cloudflared`.

```bash
cd alexa-skill
# 1. Túnel HTTPS gratis (te da una dirección https://xxxx.trycloudflare.com)
cloudflared tunnel --url http://localhost:8080
# 2. En otra terminal, con esa dirección:
STREAM_SECRET="una-clave-larga-al-azar" \
PUBLIC_URL="https://xxxx.trycloudflare.com" \
node src/server.mjs
```

Variables opcionales: `AUDIO_QUALITY=saver` (menos datos), `YT_REGION=ES`
(o `MX`, `US`...), `ALEXA_SKILL_ID=amzn1.ask.skill...` (acepta solo tu skill).

## Crear la skill en Amazon

1. Entra en https://developer.amazon.com/alexa/console/ask con la misma cuenta de tu Echo.
2. **Create Skill** → nombre "Koda", idioma Español (el de tu Echo), tipo **Custom**,
   hosting **Provision your own**, plantilla **Start from scratch**.
3. **Interaction Model → JSON Editor**: pega el archivo de tu idioma de
   `skill-package/interactionModels/custom/` y pulsa **Save** y **Build**.
4. **Interfaces**: activa **Audio Player** y guarda.
5. **Endpoint**: HTTPS, `https://TU-DIRECCION/alexa`, certificado
   "My development endpoint is a sub-domain of a domain that has a wildcard certificate".
6. **Test**: cambia a **Development**. Ya funciona en tus Echo.

Úsalo diciendo: "Alexa, pide a reproductor koda que ponga Bad Bunny".
Luego: "Alexa, siguiente", "Alexa, pausa", "Alexa, continúa".
