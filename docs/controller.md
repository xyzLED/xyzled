# The controller's web page

Open `http://<hostname>.local` (for example `http://xyzled-1a2b.local`) or the controller's IP address. The page works
on phones and computers. To see it without hardware, try the controller demo on the website.

## Control

- **Power and brightness.** On and off fade smoothly.
- **Effects:**
  - **3D** effects use the map. Most have a speed, a size or amount, and one or two colors. Some also have an axis: *X*,
    *Y*, *Z (up)* or a custom direction. For several of them, a black first color means "random colors".
  - **Along the string** effects follow the order of the LEDs on the wire, and need no map.
  - Without a map, 3D effects use a stand-in cone layout, so they still look reasonable.
- **Preview.** Shows what the LEDs are doing on your map, live. Drag to rotate.
- **Presets.** Save up to 8 combinations of effect, colors and settings.

## LEDs

- **Outputs:** see [Wiring and LED types](wiring.md).
- **Segments:** ranges of LEDs (start included, stop excluded) with:
  - **Spacing:** the wire length between neighboring LEDs, in mm. The mapper uses it for real-world scale.
  - **Lead-in:** extra wire before the first LED of the segment, for example a jumper between two strings.
  - **Max brightness:** a brightness cap for just those LEDs.
- **Power supply limit**, **Current per LED at full white**, **Frame rate** and **Gamma**: see [Power](wiring.md#power).
- **On startup:** restore the last state, or load a preset.

## Map

- **Start mapping:** turns on Bluetooth for the phone. See the [Setup guide](setup.md#6-map-the-leds).
- **Mapper app address:** shown on this page while mapping. It defaults to `https://xyzled.github.io/xyzled/mapper/`.
- **Import and export:** upload or download the map as CSV (`index,x,y,z` in meters, or relative units). The mapper's CSV
  export can be uploaded as is.

## Wi-Fi

- Network, password and hostname. **Scan** lists nearby networks.
- If the controller can't reach your network, it opens its own access point, **xyzLED-XXXX**. The default password is
  `xyzledsetup`; change it here.

## System

Firmware version, uptime, memory, current estimate, frame rate, and any LED output error. From here you can:
- **update the firmware over Wi-Fi** with the `xyzled-<chip>.bin` file for your chip from the project's **Releases**
  page (for example `xyzled-esp32c3.bin`), or with `firmware/build/xyzled.bin` if you build it yourself. Settings and
  the map are kept;
- **restart** the controller.

## HTTP API

All endpoints use JSON unless noted.

| Endpoint | Method | What it does |
|---|---|---|
| `/api/state` | GET, POST | Current state: `on`, `bri` (0–255), `fx`, `speed`, `intensity`, `c1`, `c2` (`[r,g,b]`), `axis` (`[x,y,z]`). POST changes only the keys you send. `{"on":"t"}` toggles, `{"ps":0}` loads preset 1. |
| `/json/state` | GET, POST | The same, at WLED's address, so simple WLED integrations can switch it on and off and set the brightness. |
| `/api/effects` | GET | Effect list with names and which settings each uses. |
| `/api/live` | GET | The current LED colors: 3 bytes (r, g, b) per LED. |
| `/api/info` | GET | Version, uptime, memory, LED count, Wi-Fi and map status. |
| `/api/config` | GET, POST | Settings: outputs, segments, power limit, Wi-Fi, hostname. POST changes only the keys you send. |
| `/api/presets` | GET, POST | `{"action":"save","slot":0,"name":"…"}`, `"load"`, `"delete"`. |
| `/api/map` | GET, POST, DELETE | The map as CSV. POST takes `?units=m` or `?units=rel`. |
| `/api/mapping` | POST | `{"active":true}` or `false`: start or stop mapping mode. |
| `/api/update` | POST | Firmware image (`.bin`) as the request body. |
| `/api/reboot` | POST | Restart. |

Example: `curl -X POST http://xyzled-1a2b.local/api/state -d '{"on":true,"bri":128}'`
