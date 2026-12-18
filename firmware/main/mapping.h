// Mapping mode: Bluetooth is switched on only while mapping. The phone app (served over HTTPS
// elsewhere) drives the LEDs through the BLE protocol below, then uploads the 3D map.
//
// Protocol (RX characteristic, write; TX characteristic, notify). Multi-byte values little-endian.
//   0x01 INFO                                  -> 0x81 [ver, nOut, maxFrames, total16, {pin, count16, max16} * nOut]
//   0x02 CONFIG    [n, count16 * n]            -> 0x81 (output LED counts; saved)
//   0x03 BRIGHT    [bri]
//   0x04 FILL      [r, g, b, seq]              -> 0xA0 seq (after the LEDs show it)
//   0x05 PALETTE   [r,g,b * 4]
//   0x06 FRAME     [frame, off16, data...]     (2 bits per LED, palette index)
//   0x07 SHOWFRAME [frame, seq]                -> 0xA0 seq
//   0x08 PIXELS    [start16, (r,g,b)...]
//   0x09 SHOW      [seq]                       -> 0xA0 seq
//   0x0A HIGHLIGHT [idx16, r, g, b, seq]       -> 0xA0 seq
//   v2 additions:
//   0x0B SEGMENTS                              -> 0x82 [n, {start16, stop16, spacing16 (0.1 mm), lead16 (0.1 mm), maxBri} * n]
//   0x0C MAPDATA   [off16, (x16, y16, z16)...] (int16; INT16_MIN = no position)
//   0x0D MAPCOMMIT [count16, units, seq]       -> 0xA0 seq (stored to flash) or 0xE0 4
//   0x0E END       [seq]                       -> 0xA0 seq, then Bluetooth turns off
//   v3 additions:
//   0x0F PREVIEW   [fx, speed, intensity, r, g, b, seq] -> 0xA0 seq, or 0xE0 6 (unknown effect)
//                  Runs an effect (c1 = r,g,b) on the map sent with MAPDATA, without storing it
//                  (falls back to the stored map). fx = 0xFF stops it; FILL, SHOWFRAME, SHOW and
//                  HIGHLIGHT stop it too. Effect ids: see effects.c (3 = random plane sweep).
//   errors: 0xE0 [code]
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#include "freertos/FreeRTOS.h"

#define MAPPING_PROTOCOL_VERSION 3

void mapping_init(void);
esp_err_t mapping_start(void);
void mapping_stop(void);          // not from the BLE host task
void mapping_request_stop(void);  // from anywhere
bool mapping_active(void);
bool mapping_connected(void);
uint32_t mapping_command_count(void);
const char *mapping_device_name(void);

// render task side
void mapping_enter(void);
void mapping_process(TickType_t wait);
