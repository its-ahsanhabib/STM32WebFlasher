# STM32 Web Flasher — Handover

As of 2026-12-08 · latest commit `b419acc` (Add ST-LINK flash support for STM32H7)

## Summary

STM32 Web Flasher is a browser-only STM32 programmer, modelled on STM32CubeProgrammer, that runs on Windows and Linux with nothing to install.
It is live on GitHub Pages and works end to end against its built-in simulator.
The ST-LINK and USB DFU paths are written to spec but have not yet been run on real boards.

| Item | Value |
| --- | --- |
| Live site | https://itsahsan.me/STM32WebFlasher/ |
| Repository | https://github.com/its-ahsanhabib/STM32WebFlasher |
| Branch | `master` (deploys on every push) |
| Stack | TypeScript 5.6, React 18, Vite 5.4, Vitest 2.1 |
| Browser APIs | Web Serial (UART), WebUSB (ST-LINK, DFU); Chromium only |
| Tests | 199 unit and integration tests plus a headless-Chrome end-to-end test, all passing, no hardware needed |
| Design doc | [ARCHITECTURE.md](ARCHITECTURE.md) |

## Architecture

The app is static files with no server code: every USB and serial byte is sent by the browser.
The core under `src/core` uses no framework and is tested in Node; the UI only talks to the `Programmer` interface.

```
┌──────────────────────────────────────────────────────────────────────┐
│ React UI (src/ui)                                                    │
│ Connection panel, Program / Memory / Erase / Setup, log, progress    │
└──────────────────────────────────┬───────────────────────────────────┘
┌──────────────────────────────────▼───────────────────────────────────┐
│ Operations (flasher/operations.ts)                                   │
│ align, plan erase, program, verify, read, mass erase, run            │
└──────────────────────────────────┬───────────────────────────────────┘
┌──────────────────────────────────▼───────────────────────────────────┐
│ Programmer interface (flasher/types.ts) — one adapter per interface  │
└──────────────────────────────────┬───────────────────────────────────┘
┌──────────────────────────────────▼───────────────────────────────────┐
│ Protocols (src/core/protocols)                                       │
│  UART bootloader      │ USB DFU (DfuSe)       │ ST-LINK V2/V2-1/V3    │
│  AN3155 + simulator   │ AN3156, 0483:df11     │ SWD + flash drivers   │
└──────────────────────────────────┬───────────────────────────────────┘
┌──────────────────────────────────▼───────────────────────────────────┐
│ Transport: Web Serial · WebUSB · in-memory (simulator)               │
└──────────────────────────────────────────────────────────────────────┘
Shared: formats (HEX/SREC/ELF/BIN → MemoryImage), targets (device PIDs,
flash geometry, erase planner), util (errors, logger, progress, bytes).
```

Extension points:

- **New interface:** implement `Programmer` in `src/core/flasher`.
- **New ST-LINK family:** add a driver in `src/core/protocols/stlink/flash-drivers.ts` and a case in `createFlashDriver`.
- **New chip:** add its PID and layout in `src/core/targets/devices.ts`.

## Support status

Only the simulator path is proven end to end; every hardware path still needs a first run on a real board.

| Interface | Read | Erase | Program / verify | Run | Validation so far |
| --- | --- | --- | --- | --- | --- |
| Simulator (UART model) | yes | yes | yes | yes | CI tests + headless Chrome on the live site |
| UART bootloader (AN3155) | yes | yes | yes | yes (GO) | Protocol tested against the simulator only |
| USB DFU (DfuSe) | yes | yes | yes | yes (leave) | Written to spec; layout parser unit-tested |
| ST-LINK V2 / V2-1 / V3 | yes | per family | per family | yes | F722 + V2-1 on hardware (program, verify, reset, SWD clock, connect under reset); every driver checked against a register model |

ST-LINK flash programming by family:

| Family | ST-LINK programming | Notes |
| --- | --- | --- |
| F0, F1, F3 | yes | 16-bit writes; XL dual bank handled |
| F2, F4, F7 | yes | x32 PSIZE; bank-2 sectors numbered from 12 |
| G0, C0, G4, L4, WB, WL | yes | 64-bit double-word writes |
| H7 (H74x/75x, H72x/73x, H7A3/B3/B0) | yes | 32- or 16-byte flash words; bank 2 fixed at 0x08100000 |
| L0, L1, L5, U5 | read only | Use UART or DFU to program |

SWO trace: live ITM console over ST-LINK (WebUSB, no OpenOCD), decoders copied from DD-SWOV. Families: F1, F2, F3, F4, F7, G4, L4, WB, L5, U5. Tested on hardware (STM32F722 + ST-LINK/V2-1), a fake probe and a simulated stream.

Serial monitor: UART log console over Web Serial. Shows Error/Warn/Info/Debug/Verbose levels (ESP-IDF, Zephyr and keyword formats), filters by tag and regex, shows ANSI colours, has a plain-text toggle, and sends lines with a chosen line ending, with ↑/↓ history and saved one-click commands. It can reset the target through the ST-LINK to capture the boot log, and reopens the port by itself after an unplug. Also: hex view, highlight rules, pause (by hand or on the first error), time since the previous line, recording to a file and DTR/RTS buttons, a live plot of numbers in the log, and a HardFault decoder that names addresses from the ELF. Tested with the simulated device in headless Chrome and on hardware (STM32F722 USART2 through the ST-LINK/V2-1 VCP on a Nucleo MB1136, 115200 8N1).

File formats: Intel HEX, Motorola S-record, ELF32 (PT_LOAD at physical address) and raw BIN with a chosen base address.

## Develop, test and deploy

A push to `master` runs tests, builds and deploys to GitHub Pages automatically; there is no manual release step.

| Command | What it does |
| --- | --- |
| `npm install` | Install dependencies (Node 18 or later; CI uses Node 20) |
| `npm run dev` | Dev server at http://localhost:5173 (open in Chrome or Edge) |
| `npm test` | Vitest: formats, geometry, UART simulator, flash driver models, SWO, serial monitor |
| `npm run e2e` | After a build: the built site in headless Chrome against the simulators (`CHROME_PATH`, `E2E_SHOTS=dir` for screenshots) |
| `npm run typecheck` | TypeScript strict check of `src` and `tests` |
| `npm run build` | `tsc` + Vite build into `dist/` (relative asset paths, `base: './'`) |

**CI and hosting.** [.github/workflows/pages.yml](../.github/workflows/pages.yml) runs on push to master/main or by hand: checkout, Node 20, `npm ci`, test, build, e2e, upload `dist`, deploy-pages. [ci.yml](../.github/workflows/ci.yml) runs test, build and e2e on pull requests and other branches, and uploads screenshots when e2e fails.
The site is an installable PWA: `public/sw.js` fetches the page network-first and serves hashed assets from its cache, so a release shows up on the next load and the app starts offline.
Settings → Pages → Source must stay on **GitHub Actions**; "Deploy from a branch" serves the raw source and shows a blank page.
The custom domain comes from the account's Pages settings.

**Trying it without hardware.** Choose Simulator → Connect, then drop a `.bin` or `.hex` on the Program tab.
Simulated targets: F103 (64 KB), G071, and F103 with readout protection.

**Host setup for real boards.**

- Linux: install [udev/49-stm32.rules](udev/49-stm32.rules) into `/etc/udev/rules.d`, reload udev, and add the user to the `dialout` group.
- Windows: ST-LINK and USB-serial adapters work with their standard drivers. DFU needs WinUSB bound to "STM32 BOOTLOADER" (Zadig).
- Both: a Chromium browser, served over HTTPS or localhost. Close STM32CubeProgrammer first; it holds the ST-LINK.

## Risks and limitations

The largest risk is that no hardware path has run on a real chip, so first use may expose protocol timing or register mistakes.

| Risk | Impact | Mitigation |
| --- | --- | --- |
| DFU, UART and most ST-LINK families never run on hardware (only F722 over ST-LINK so far) | Flashing may fail or stall on first use | Bench-test each interface (tasks 1–4); verbose log + Save to report |
| H7 driver checked only against a model written from the reference manuals | A misread register bit would also be in the model | Test on an H743 and an H7A3 board before announcing H7 support |
| ST-LINK writes one H7 flash word per USB transfer | H7 programming is slow | Batch words or use a RAM flash loader (task 10) |
| SWO tested on one board only (F722 + ST-LINK/V2-1) | Other families' clock models and STLINK-V3 rates are untested | Finish task 15 on an F4/L4 board and a V3 probe |
| ST-LINK/V2-1 buffers only 2048 bytes of SWO (measured), about 26 ms at 77 KB/s | Any page stall longer than that drops bytes; shown as "probe overruns" in the SWO stats. After batched log trimming and cheaper rendering: 0 overruns on the F722 board at 2 Mbaud (2026-12-09) | Keep the SWO tab cheap to render; consider polling from a worker; lower the SWO baud or ITM traffic |
| Copied DD-SWOV decoders can drift from upstream | A fix in one project does not reach the other | Fix upstream first, then copy; see src/core/swo/README.md |
| Chromium only | No Firefox or Safari users | Clear message in the UI; no workaround exists |
| Option-byte writes untested on hardware | A wrong register bit could misconfigure a chip (RDP level 2 is blocked in code) | Bench-test on spare chips first (task 5) |
| Erase timeouts are fixed values | Large mass erases on slow parts might time out | Per-family timeouts tuned from hardware tests (task 8) |
| The page has full USB access once the user picks a device | A modified copy of the site could misuse a connected probe | Load it only from the official URL; consider pinned releases |

## Remaining work

The next step is a hardware bench test of all three real interfaces (P0); new features come after that, starting with option bytes and the missing ST-LINK families. Tasks 19–26 are future scope: ideas agreed on 2026-12-09 and not scheduled yet. Faster ST-LINK programming is task 10, and work that needs other hardware is tasks 1–7, 15 and 17.

| # | Task | Priority | Status | Done when |
| --- | --- | --- | --- | --- |
| 1 | Bench-test ST-LINK on F103 (Blue Pill), F411/F446 and G0/L4 boards | P0 | Not started | Connect, read, erase, program, verify and run pass on each, on Windows and Linux |
| 2 | Bench-test the ST-LINK H7 driver on an H743/H750 and an H7A3/H7B0 board | P0 | Not started | Both banks programmed and verified; sector erase hits only the chosen sector |
| 3 | Bench-test USB DFU on an F4 or F0/G0 board, including Windows with WinUSB | P0 | Not started | Program, verify and leave-DFU work; layout read correctly from the device |
| 4 | Bench-test the UART bootloader with a USB-serial adapter, including DTR/RTS auto boot entry | P0 | Not started | Full flow on real silicon; readout unprotect tested on a spare chip |
| 5 | Option bytes: read and edit RDP, BOOT and write protection (UART, DFU, ST-LINK) | P1 | In progress | Done: tab + ST-LINK F0–F4/F7/G0/G4/L4 + UART F0/F1/F3. Left: hardware test, G/L WRP registers, DFU, UART for other families |
| 6 | ST-LINK flash drivers for L0/L1 | P1 | Not started | Program and verify pass on an L0 and an L1 board |
| 7 | ST-LINK flash drivers for L5/U5 (non-secure, TrustZone off) | P1 | Not started | Program and verify pass on an L5 or U5 board |
| 8 | Per-family erase and program timeouts, tuned from bench results | P1 | Not started | No timeout on full mass erase of the largest part in each family |
| 9 | SWD clock speed selector and connect-under-reset option | P1 | Done 2026-12-09 (F722 + V2-1: 4 MHz 140 KB/s, 480 kHz, 100 kHz; under reset halts at the reset vector). Left: STLINK-V3 rates | Targets running low-power firmware connect reliably |
| 10 | Faster ST-LINK programming: batch writes or a RAM flash loader | P2 | Not started | H7 2 MB program time comparable to DFU |
| 11 | Installable PWA with offline cache | P2 | Done 2026-12-09 (e2e test starts the app with the server stopped) | Site installs from Chrome and works with no network |
| 12 | Browser end-to-end test in CI (headless Chrome + simulator) | P2 | Done 2026-12-09 (`e2e/smoke.mjs`, runs before deploy and on PRs) | CI fails if the simulator flow breaks in the built site |
| 13 | Register-model unit tests for the F0/F1/F3, F2/F4/F7 and G0/G4/L4 drivers, like the H7 test | P2 | Done 2026-12-09 (`tests/flash-drivers.test.ts`, 17 tests) | Each driver's erase and program sequence checked in CI |
| 14 | Versioned releases (tag + changelog) and a hardware compatibility list in the README | P2 | Done 2026-12-09: v0.1.0 tagged with CHANGELOG.md and the README list. Keep both updated for each release | Every release lists the boards it was tested on |
| 15 | Bench-test SWO capture on a Nucleo-F411/F446 and an ST-LINK V3 board | P0 | In progress | Done 2026-12-09 on STM32F722RET6 + ST-LINK/V2-1 (V2J48): clock detected (HSI 16 MHz), 2 Mbaud, 0 invalid/sync losses/overflows, text + float32 + uint ports correct. Left: F4/L4 board, STLINK-V3, reset-on-start |
| 16 | Port DD-SWOV's plotter, DWT profiler and ELF symbols into the SWO tab | P2 | Done 2026-12-09 (F722: TIM2/SysTick/TIM3 timing from port-31 markers, hotspots by function from the ELF). Left: Gantt timeline, recording/replay | Data ports plot live; exception trace and PC sampling show interrupt and hotspot tables |
| 17 | SWO for STM32H7 (SWO unit at 0x5C003000, separate trace clock) | P2 | Not started | printf captured on an H743 Nucleo |
| 18 | Test the Serial monitor on hardware (ST-LINK VCP and a USB-UART adapter) | P1 | In progress | Done 2026-12-09 on STM32F722 + ST-LINK/V2-1 VCP (MB1136) at 115200: test log lines received and shown. Reset target via ST-LINK checked on the same board. Left: confirm each level badge and plain mode on hardware, auto-reconnect after a real unplug, USB-UART adapter, 921600, 10-minute run. Target: Logs from a board at 115200 and 921600 shown with correct levels, and no lost lines over 10 minutes |
| 19 | Live variable watch: read globals by ELF name over SWD while the core runs, table + live plot | P2 | Future | Several variables on the F722 update at 10 Hz or more without halting the core; values match the firmware |
| 20 | Peripheral register viewer from ST SVD files (decoded bit fields, editable) | P2 | Future | GPIO/RCC/TIM registers of the F722 shown and edited with field names from its SVD |
| 21 | Read the fault over SWD: halt, read CFSR/HFSR/MMFAR/BFAR and the stacked frame, reuse the HardFault decoder | P2 | Future | A deliberate fault on the F722 is decoded with no UART or SWO output from the firmware |
| 22 | Mini debugger: halt/step/run, core registers, FPB breakpoints on ELF function names | P3 | Future | Break on a function, step and read registers on the F722 |
| 23 | SEGGER RTT console over SWD (also for Cortex-M0/M0+, which have no SWO) | P2 | Future | RTT text from test firmware shown with no lost bytes at full speed |
| 24 | Auto re-flash when the build output changes (File System Access API) | P3 | Future | Saving a new .elf/.hex reprograms and resets the board without a click |
| 25 | Firmware update link: `?fw=<url>` opens the page with the file loaded (CORS-enabled hosts) | P3 | Future | One link takes a user from opening the page to a programmed board |
| 26 | Production mode: program boards in a row, write a serial number or unique ID per board, CSV log | P3 | Future | Ten boards programmed in a row with distinct serials and a complete log |
