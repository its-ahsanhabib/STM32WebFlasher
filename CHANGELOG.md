# Changelog

All notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/). Each release lists the hardware it was
tested on; see the [hardware compatibility list](README.md#hardware-compatibility).

## Unreleased

### Documentation
- User manual ([docs/USER_MANUAL.md](docs/USER_MANUAL.md), also as a PDF) covering every feature, with screenshots and a demo ELF for a hardware-free tour. `npm run manual:shots` and `npm run manual:pdf` regenerate them.

### Fixed
- Offline mode: the service worker ignores `Vary` when it looks up cached files, so a server that sends `Vary: Origin` no longer breaks offline loads.
- A stray brace in the stylesheet (CSS minifier warning).

## 0.1.0 - 2026-12-09

First public version. Tested on hardware: STM32F722RET6 with an ST-LINK/V2-1 (firmware V2J48, Nucleo MB1136 VCP).

### Flashing
- Program, verify, read, erase and run over three interfaces: ST-LINK (V2, V2-1, V3) over WebUSB, the UART
  system bootloader (AN3155) over Web Serial, and USB DFU (DfuSe, AN3156) over WebUSB.
- A simulator (byte-accurate UART bootloader model) for trying the app without a board.
- File formats: Intel HEX, Motorola S-record, ELF and raw `.bin` with a start address.
- ST-LINK flash drivers for F0/F1/F3, F2/F4/F7, G0/C0/G4/L4/WB/WL and H7 (both banks, 16- or 32-byte flash words).
- ST-LINK: SWD clock selector (5 kHz to 4 MHz on V2, up to 24 MHz on V3) and connect under reset, for targets
  that sleep or reconfigure the SWD pins.
- Option-byte editor: RDP, user configuration and write protection over ST-LINK (F0–F4/F7/G0/G4/L4) and
  UART (F0/F1/F3). RDP level 2 is never written.

### SWO trace
- Live ITM console straight from the ST-LINK, with no OpenOCD: per-port types (text, int, uint, hex, float32,
  hidden), ANSI colours, regex filter, export.
- CPU clock detected from the chip's clock registers.
- Live plot of number ports and `key=value` text.
- Profiler: interrupt timing from ISR markers on port 31 (DD-SWOV `swo_isr_event()`) or hardware exception
  trace, and PC-sampling hotspots, with function and handler names from the firmware ELF.
- Lossless capture: the ST-LINK/V2-1's 2 KB SWO buffer overflowing is detected and reported as
  "probe overruns", and the page stays cheap enough to read it in time at 2 Mbaud.

### Serial monitor
- UART log view with ESP-IDF log levels, tag and regex filters, ANSI colours and a plain-text mode.
- Reset the target from the tab (ST-LINK), auto-reconnect, command history and saved commands.
- Hex view, highlight rules, pause on error, time between lines, record to file, DTR/RTS control.
- Live plot of `key=value` numbers and a HardFault decoder (CFSR/HFSR bits, stacked registers, ELF symbols).

### App
- Installable as an app (PWA) and works offline once loaded.
- CI: unit and register-model tests, then an end-to-end test of the built site in headless Chrome against
  the simulators, before every deploy.
