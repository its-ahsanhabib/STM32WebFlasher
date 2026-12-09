# STM32 Web Flasher

Program STM32 microcontrollers from a web page on **Windows and Linux**, with nothing to install.
It is modelled on STM32CubeProgrammer and runs entirely in the browser through Web Serial and WebUSB.

| Interface | Transport | What it does |
|-----------|-----------|--------------|
| **ST-LINK** (V2, V2-1, V3) | WebUSB, SWD | Identify, read, erase, program, verify, reset/run |
| **UART bootloader** (AN3155) | Web Serial | Same, plus optional DTR/RTS auto boot entry and readout unprotect |
| **USB DFU** (DfuSe, AN3156) | WebUSB | Same, using the chip's USB system bootloader |
| **SWO trace** | WebUSB (ST-LINK) | Live ITM console: printf text and values from the target, per-port view, filter, live plot of number ports, export |
| **Serial monitor** | Web Serial (any USB-UART, ST-LINK VCP) | UART log view: Error/Warn/Info/Debug/Verbose levels as in ESP-IDF, tag and regex filters, ANSI colours, a plain-text toggle, reset the target from the tab (ST-LINK) to capture the boot log, auto-reconnect, command history and saved commands, hex view, highlight rules, pause on error, time between lines, record to file, DTR/RTS, live plot of `key=value` numbers, HardFault decoder with ELF symbols, export |
| **Simulator** | in-memory | Byte-accurate UART bootloader model, for trying the app without hardware |

File formats: Intel HEX, Motorola S-record, ELF (`.elf/.axf/.out`) and raw `.bin` with a start address you choose.

## Quick start

```bash
npm install
npm run dev        # http://localhost:5173 — open in Chrome or Edge
npm test           # unit + protocol integration tests (no hardware needed)
npm run build      # static site in dist/ — host on any HTTPS server
```

### Deploying to GitHub Pages

Pushing to `master` runs [.github/workflows/pages.yml](.github/workflows/pages.yml), which tests, builds and deploys `dist/`.
Enable it once under **Settings → Pages → Build and deployment → Source: GitHub Actions**.
GitHub Pages is served over HTTPS, which Web Serial and WebUSB require.

To try it without a board, pick **Simulator → Connect** and drop any `.bin` or `.hex` file on the Program tab.

## Requirements

- Chrome, Edge or another Chromium browser (v89 or later). Firefox and Safari do not implement Web Serial or WebUSB.
- The page must be served over HTTPS or from `localhost`.
- **Linux:** install [docs/udev/49-stm32.rules](docs/udev/49-stm32.rules) and add your user to the `dialout` group.
- **Windows:** ST-LINK and UART work with their standard drivers. DFU needs the WinUSB driver on "STM32 BOOTLOADER" (install it with Zadig).

The app's **Setup** tab has the full instructions, wiring notes and the ST-LINK support matrix.

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design, the protocol notes, the test strategy and the roadmap.
[docs/HANDOVER.md](docs/HANDOVER.md) has the current status, risks and the prioritised remaining-work list.

```
src/core/      framework-free and unit-tested in Node
  formats/     hex / srec / elf / bin → MemoryImage
  targets/     device database (AN2606 PIDs), flash geometry, erase planner
  transport/   Web Serial transport
  protocols/   uart (AN3155 + simulator), dfu (DfuSe), stlink (USB protocol, flash, option-byte and SWO drivers)
  swo/         ITM/TPIU decoders from DD-SWOV + browser SWO session
  monitor/     serial monitor: log-level parser, line buffer, Web Serial link + simulated device
  flasher/     Programmer interface, one adapter per protocol, generic program/verify/erase operations
src/ui/        React UI
```

## Status

- Tested in CI against the simulator: UART bootloader protocol, every file format, flash geometry, erase planning, DfuSe layout parsing, verify and cancel. The full UI flow was also exercised in headless Chrome.
- **Written to spec but not yet tested on real hardware:** the DFU and ST-LINK paths. Report any issue together with the log (Log → Verbose → Save).
- ST-LINK flash programming covers F0/F1/F3, F2/F4/F7, G0/C0/G4/L4/WB/WL and H7. On L0/L1, L5 and U5 it can only read for now, so use UART or DFU to program those chips.
- Option bytes (RDP, user configuration, write protection) can be read and edited on the **Option Bytes** tab: over ST-LINK for F0/F1/F2/F3/F4/F7/G0/G4/L4, over UART for F0/F1/F3. RDP level 2 is never written. Checked against the simulator and register models, not yet on hardware.
- SWO capture runs straight from the ST-LINK over WebUSB. No OpenOCD is needed. The ITM/TPIU decoders come from [DD-SWOV](https://github.com/its-ahsanhabib/DD-SWOV) (see `src/core/swo/README.md`). Tested on an STM32F722 with an ST-LINK/V2-1 at 2 Mbaud, with no lost data. The CPU clock is detected from the chip. Ports can be shown as text, int, uint, hex or float32, or hidden. H7 and Cortex-M0/M0+ parts are not supported.
- The H7 driver is checked against a register-level model of the H7 flash controller (`tests/h7-driver.test.ts`), not yet on a real H7.
