# Building from source

## Firmware

The firmware is an ESP-IDF project in `firmware`. It needs ESP-IDF 5.3 or newer and is tested with 6.1.

```sh
cd firmware
idf.py set-target esp32c3          # once: esp32, esp32s3, esp32c3 or esp32c6
idf.py build
idf.py -p <port> flash monitor     # e.g. COM9 or /dev/ttyUSB0
```

**Windows with Espressif's installer (EIM):** `idf.py` is only available in the "ESP-IDF PowerShell". The `idf.ps1`
wrapper activates ESP-IDF for you, so `.\idf.ps1 build` works from any PowerShell. If PowerShell blocks the script, run
`powershell -ExecutionPolicy Bypass -File .\idf.ps1 build`.

The controller's Map page points to the mapper at `https://xyzled.github.io/xyzled/mapper/` by default. A fork that
hosts its own copy can put its address in `firmware/main/mapper_url.txt` before building; the GitHub workflow does
this automatically, using the repository's own GitHub Pages address.

**Where things are:**

| File | What it does |
|---|---|
| `main/leds.c`, `main/ledtypes.c` | LED output drivers and the list of chip types |
| `main/effects.c` | Effects |
| `main/mapping.c`, `main/ble_map.c` | Bluetooth mapping mode |
| `main/web.c`, `main/www/index.html` | HTTP API and the web page (embedded in the firmware) |
| `main/config.c` | Settings, stored in flash |

## Website and mapper

The website lives in `web/`. It has three pages:

| Page | Source |
|---|---|
| Home page | `web/index.html` |
| Mapper app | `web/mapper/` |
| Controller demo | Generated from the firmware's `main/www/index.html` |

```sh
cd web
npm install
npm run dev          # https://localhost:5173 (see below for phones)
npm test             # code decoding, 3D solver, simulated captures
npm run build        # web/dist
```

**WebAssembly:** `scripts/build-effects.mjs` compiles two pieces of C to WebAssembly: the mapper's image processing
(`src/core/wasm/vision.c`) and, for the controller demo, the firmware's own effect code. It uses a Clang compiler
packaged for npm, which it downloads on first use (about 100 MB), so no system compiler is needed. `npm run dev`,
`npm test` and `npm run build` run it automatically.

**Testing on a phone:** the camera and Web Bluetooth only work on secure pages (HTTPS or `http://localhost`). Pick one:

- **USB:** enable USB debugging, run `adb reverse tcp:5173 tcp:5173`, and open `http://localhost:5173/mapper/` in Chrome
  on the phone.
- **Wi-Fi:** run `bash scripts/dev-cert.sh <your PC's IP>` once. That creates a certificate authority and a certificate
  for the dev server. Install the CA on the phone from `https://<PC IP>:5173/xyzled-ca.crt`, then open
  `https://<PC IP>:5173/mapper/`.

**Diagnostics:** the mapper can upload each view's photos and measurements, plus the solver log. This is off by
default; turn it on under the camera settings. Without an address it sends to the dev server, which saves the uploads in
`web/diagnostics/`.

## Publishing

`.github/workflows/build.yml` builds the firmware for ESP32, ESP32-S3, ESP32-C3 and ESP32-C6 and the website.

- **Every push to `main`** publishes the website on GitHub Pages. The site's installer always installs the latest
  release; its files are copied from the release onto the site, because browsers can't download release files from
  another page. Until the first release exists, it installs the firmware built from `main`.
- **Every push to another branch** publishes a preview of the website at `<site>/preview/<branch>/`, for example
  `https://xyzled.github.io/xyzled/preview/fix-capture-speed/` for the branch `fix/capture-speed`. The preview's
  installer installs that branch's firmware, which points the controller at the preview's mapper. Deleting the branch
  removes its preview.
- **Pushing a tag** such as `v0.3.0` creates a release with each chip's files, then rebuilds the website so its
  installer installs that release. The tag has to match `FW_VERSION` in `firmware/main/config.h`, so bump that first:

  ```sh
  git tag v0.3.0 && git push origin v0.3.0
  ```
- **Pull requests from forks** build everything but publish nothing.

The site is kept in the `gh-pages` branch, which the workflow rewrites on every publish. GitHub Pages has to serve it:
**Settings → Pages → Source: Deploy from a branch**, branch `gh-pages`, folder `/ (root)`.
