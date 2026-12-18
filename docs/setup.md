# Setup guide

This takes you from parts on a desk to effects playing on your mapped lights. Expect about an hour, most of it
wiring and the first scan.

## 1. What you need

- **An ESP32 board.** Any ESP32, ESP32-S3, ESP32-C3 or ESP32-C6 board with 4 MB of flash works, such as
  an ESP32 DevKit, an ESP32-S3 DevKit or an ESP32-C3 SuperMini. The ESP32-S2 isn't supported: it has no Bluetooth,
  which mapping needs.
- **Addressable LEDs.** Strings or strips where each LED can be set on its own: WS2812B, SK6812, WS2811, APA102 and most
  other chips WLED supports. See [Wiring and LED types](wiring.md) for the full list. A plain single-color or RGB
  strip without per-LED control can't be mapped.
- **A power supply** with the right voltage for the LEDs (5 V, 12 V or 24 V) and enough current. Roughly 60 mA per
  5 V LED at full white, though the controller can cap it.
- **An Android phone with Chrome.** The mapper uses Web Bluetooth, which iPhones don't have.
- **A computer with Chrome or Edge** and a USB cable for installing the firmware.

## 2. Install the firmware

1. Plug the ESP32 into the computer with a USB cable.
2. Open [xyzled.github.io](https://xyzled.github.io/) in Chrome or Edge and press **Install on an ESP32**.
3. Pick the board's serial port and confirm. The installer recognizes the chip, erases it and installs the latest
   release.

To flash by hand instead, download `xyzled-<chip>-full.bin` for your chip from the project's **Releases** page and
write it at offset `0x0` with esptool or another flasher.

If the board isn't listed, it may need a USB driver (CP210x or CH340, depending on the board), or a charge-only
cable is in use. Some boards have to be put into download mode by holding **BOOT** while pressing **RESET**.

To build the firmware yourself instead, see [Building from source](building.md).

## 3. Connect the LEDs

The short version is below. [Wiring and LED types](wiring.md) has the details for each chip and for longer runs.

- **Power:** LED + and − go to the power supply. The ESP32's GND goes to the same −.
- **Data:** the LED data input goes to a GPIO. The default is **GPIO 16** on ESP32 and ESP32-S3, and **GPIO 4** on
  ESP32-C3 and ESP32-C6; you can change it later.
- **Clocked chips** (APA102, WS2801 and the like) also need a clock wire.
- **Long data wires or 12/24 V strings:** use a level shifter, such as a 74AHCT125, between the ESP32 and the LEDs.

Don't power a whole string through the ESP32 board's 5 V pin. Only a few LEDs at low brightness are safe that way.

## 4. Get it on Wi-Fi

1. On first start the controller opens a Wi-Fi network called **xyzLED-XXXX** with the password `xyzledsetup`.
2. Join it with a phone or computer. A setup page opens by itself; if it doesn't, go to `http://192.168.4.1`.
3. Open **Wi-Fi**, pick your network, enter its password and save.
4. Join your normal Wi-Fi again, then open `http://xyzled-xxxx.local`. The `xxxx` is the same as in the network
   name, and the **Wi-Fi** page shows the exact address. If `.local` addresses don't work on your device, use the IP
   address shown on that page, or find the controller in your router's device list.

While the controller is on your Wi-Fi, its own network turns off. It comes back if your Wi-Fi is unreachable. Change
its password under **Wi-Fi → Access point password**.

## 5. Tell it about your LEDs

Open **LEDs**:

1. **Outputs:** add one for each string or strip that has its own data wire. Set:
   - the LED type;
   - the GPIO (two for clocked chips);
   - the number of LEDs;
   - the color order.

   If the colors come out wrong, for example red shows as green, change the color order.
2. **Segments (recommended):** add a segment covering the LEDs and enter the **spacing**, the length of wire between
   two neighboring LEDs in millimeters. The mapper uses it to give the map real-world size and to catch mistakes.
   Strings with different spacing need one segment each.
3. **Power:** set **Power supply limit** to what your supply can deliver, minus a margin. The controller dims everything
   evenly when the LEDs would draw more.
4. Press **Save LED settings**.

Back on **Control**, pick *Rainbow* to check that every LED lights.

## 6. Map the LEDs

1. Put the lights where they'll stay, then make the room dim. A dark room isn't required, but it helps.
2. On the controller page, open **Map** and press **Start mapping**. The controller turns on Bluetooth and shows the
   mapper's address.
3. On the Android phone, open that address in Chrome. The mapper opens on the camera and asks you to connect: press
   **Connect** and pick **xyzLED-XXXX**.
4. Point the camera at the lights so the whole object is in view, and press the round **shutter** button. Hold still
   for the 3–5 seconds while the LEDs blink.
5. Walk 20–40° around the object and capture again. Repeat for 10–20 views from all sides, some higher and some lower.
   The bar under the shutter shows how many LEDs have been seen 3 or more times.
6. Open the **Map** tab and press **Solve 3D**. Green dots are located LEDs, orange ones were filled in between their
   neighbors, and red ones are suspect.
7. Check the result: tap an LED in the 3D view to light it on the real object, or press **Sweep test** to send planes of
   light through the object. They should look flat.
8. Press **Send to controller**, then **Finish**. Bluetooth turns off again.

The [Mapping guide](mapping.md) has tips for difficult objects and explains what to do when a map comes out wrong.

## 7. Play

Open **Control** on the controller's page. The effects under **3D** use the map: a plane sweeps up the real object,
fireworks burst from its top, a tide fills it from the bottom. The preview shows the effect on your own map, and you can
drag it to look from any side. Save combinations you like as **presets**, and choose under **LEDs → On startup**
whether the controller starts with the last state or a preset.
