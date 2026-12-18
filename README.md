<img src="assets/icon.svg" width="64" height="64" alt="">

# xyzLED

Map the 3D position of every LED on a tree, a wall, or anything else you've wrapped in lights, using your phone's
camera. Then let an ESP32 controller play effects that move through real space: a plane sweeping upward, fireworks
bursting from the top, rain falling down.

**Website:** [xyzled.github.io](https://xyzled.github.io/), with the browser installer, a demo of the controller
running its effects on a cone, and the mapper app.

- **Controller firmware** for ESP32, ESP32-S3, ESP32-C3 and ESP32-C6:
  - drives WS2812B, SK6812, WS2811, APA102 and most other addressable chips WLED supports, on up to 16 outputs, or
    sends to other controllers over DDP, E1.31 or Art-Net;
  - has a web page for phones and computers, with a live 3D preview of the effects on your own map;
  - includes 26 effects, 21 of them in 3D.
- **Mapper:** a web app for Android phones. It connects to the controller over Bluetooth and makes each LED blink a code
  while you take photos from around the object. It then works out where every LED is, entirely on the phone.

## Getting started

1. Install the firmware from the [website](https://xyzled.github.io/) with **Install on an ESP32** (Chrome or Edge, USB cable).
2. Wire up the LEDs, put the controller on your Wi-Fi and enter your LEDs on its **LEDs** page.
3. Press **Map → Start mapping** on the controller, open the mapper on an Android phone, and take 10–20 photos around
   the object.

The [setup guide](docs/setup.md) walks through every step. The [documentation](docs/README.md) also covers wiring and
LED types, mapping tips, the controller's web page and API, and building from source.

## Repository

| Folder | Contents |
|---|---|
| `firmware` | Controller firmware (ESP-IDF) |
| `web` | Website: home page, mapper app, controller demo |
| `docs` | Documentation |

## License

MIT: use, change and share it however you like. See [LICENSE](LICENSE). The firmware and website include other
open-source software, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
