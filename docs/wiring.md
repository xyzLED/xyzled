# Wiring and LED types

## Supported LEDs

Pick the type under **LEDs → Outputs → LED type**. Each type has a sensible default color order. If the colors come out
wrong, try another order.

**One data wire**

| LED type | Notes |
|---|---|
| WS2812B, WS2813, WS2815, SK6812 (RGB) | The common 5 V and 12 V pixels. NeoPixel, most "fairy light" strings. |
| WS2811 (800 kHz), WS2811 (400 kHz) | 12 V strips and bullet pixels. Try 400 kHz if 800 kHz flickers. |
| SK6812 (RGBW), WS2814 (RGBW) | Strips with a white LED. |
| WS2805 | RGB plus warm and cold white. |
| TM1814 (RGBW), TM1829, TM1914 | Their data line idles high, which is handled automatically. |
| APA106, PL9823 | |
| GS8208 | |
| UCS8903 (RGB), UCS8904 (RGBW) | 16 bits per color. |
| SM16825 | 16 bits per color, RGB plus warm and cold white. |
| FW1906 | RGB plus cold and warm white. |
| WS2811 white, CCT and WWA strips | Strips where one WS2811 chip drives several white LEDs. |
| Other one-wire chip | Enter the bit timing from the datasheet: high time for a 0 and a 1 bit, bit length and latch time. |

**Data and clock wires**

APA102, SK9822, HD107 (DotStar), WS2801, LPD8806, LPD6803, P9813. Set the clock speed under **More options**; the
default is 2 MHz. Lower it if long wires cause glitches.

**Over Wi-Fi**

DDP, E1.31 (sACN) and Art-Net send the LED colors to another controller, for example a WLED device, which drives its own
LEDs. These LEDs are mapped just like local ones, so the receiving controller needs to show them without much delay.
Enter its IP address. Set the port only if it isn't the standard one; for E1.31 and Art-Net, also set the first
universe.

Analog strips (single color or RGB without per-LED control) aren't supported, because a strip that is one color all
along can't be mapped.

**Tested so far:** WS2812B on an ESP32-C3. The other types use the timings WLED uses, but haven't been tried on real
hardware with this firmware yet. If one doesn't work, please open an issue.

## Outputs and pins

- **Up to 16 outputs.** LEDs are numbered across outputs in order: output 1's LEDs first, then output 2's.
- **Up to 4096 LEDs** in total, and up to 2048 per output.
- **Usable pins:** any output-capable GPIO works. The web page rejects pins the board needs for itself:

| Chip | Default data pin | Not usable |
|---|---|---|
| ESP32 | GPIO 16 | 6–11 (flash), 34–39 (input only) |
| ESP32-S3 | GPIO 16 | 19, 20 (USB), 26–37 (flash and PSRAM) |
| ESP32-C3 | GPIO 4 | 11–17 (flash), 18, 19 (USB) |
| ESP32-C6 | GPIO 4 | 12, 13 (USB), 24–30 (flash) |

Some pins are "strapping" pins that decide how the chip starts: GPIO 0, 2, 5, 12 and 15 on ESP32; GPIO 0, 3, 45 and 46 on
ESP32-S3; GPIO 2, 8 and 9 on ESP32-C3; GPIO 8, 9 and 15 on ESP32-C6. They usually work for LEDs, but if the board stops starting with LEDs attached,
move the data wire to another pin.

**Many one-wire outputs:** the chip has a fixed number of hardware channels for one-wire LEDs: 8 on ESP32, 4 on
ESP32-S3 and 2 on ESP32-C3 and ESP32-C6. With more outputs than that, the outputs take turns, which lowers the highest possible frame
rate. Each output takes about 30 µs per RGB LED: 300 LEDs take 9 ms.

**More options** for each output:
- **Skip first LEDs:** keeps some LEDs at the start dark, for example a sacrificial pixel used as a level shifter.
  These LEDs aren't part of the map.
- **Reversed:** numbers the LEDs from the far end.
- **Inverted signal:** for an inverting level shifter.
- **White channel:** for RGBW chips, sets how white is mixed in: *accurate*, *brighter*, *max* or *off*.
- **Warm ↔ cold white:** for strips with both whites.

## Power

- Connect the power supply directly to the LEDs, not through the ESP32 board. Share ground (−) between the power supply
  and the ESP32.
- For long 5 V strings, also feed power in at the end and every few meters. Otherwise the far end turns orange and dim.
- A 1000 µF capacitor across + and − at the first LED, and a 220–470 Ω resistor in the data wire close to the first LED,
  protect the LEDs.
- Set **LEDs → Power supply limit**. The controller estimates the current from the colors and dims everything evenly when
  needed. **Current per LED at full white** is about 55–60 mA for 5 V pixels; check the datasheet for others.

## Level shifting

The ESP32's data signal is 3.3 V. Many 5 V LEDs accept it over a short wire, but it isn't guaranteed. Use a level
shifter if:
- the first LED is more than about 50 cm from the board;
- the LEDs flicker or show random colors;
- the LEDs are WS2811/WS2815 on 12 V, which often need it.

A 74AHCT125 (or 74HCT245) powered from 5 V works well. An inverting shifter also works if you tick **Inverted signal**.
