# STM32 Web Flasher — Plan & Architecture

A browser-based STM32 programmer, modelled on STM32CubeProgrammer, that runs on
**Windows and Linux** with no native install. It talks to hardware directly from
the browser through the Chromium device APIs.

## 1. Goals

| # | Goal |
|---|------|
| G1 | Flash, verify, erase, read back STM32 memory from a web page |
| G2 | Same app on Windows and Linux (Chrome / Edge ≥ 89) |
| G3 | Three connection paths, like CubeProgrammer: **UART bootloader**, **USB DFU**, **ST-LINK (SWD)** |
| G4 | Load `.hex`, `.srec/.s19/.mot`, `.elf`, `.bin` |
| G5 | Zero backend: static files, can be hosted anywhere over HTTPS or run from `localhost` |
| G6 | Testable without hardware (built-in simulated target) |

Non-goals (v1): Firefox/Safari (no WebUSB/Web Serial), JTAG, STM8, external-loader
(QSPI) programming, secure-firmware-install (SFI), setting RDP level 2.

## 2. Why pure-browser (and not a native agent)

| Option | Pros | Cons |
|--------|------|------|
| **A. Pure browser (WebUSB + Web Serial)** ✅ | No install, one codebase, auto-updates | Chromium only; Windows needs WinUSB driver for DFU |
| B. Web UI + local native agent (Go/Rust, WebSocket) | Any browser, can wrap STM32_Programmer_CLI | Must ship/sign installers per OS, security surface |
| C. Electron | Full native access | It is a desktop app, not a web tool |

Decision: **A**. The core is transport-agnostic, so a native-agent transport (B) can be
added later behind the same `Transport` interface without touching protocols or UI.

## 3. Layered architecture

```
┌──────────────────────────── UI (React) ─────────────────────────────┐
│ ConnectionPanel │ TargetInfo │ Memory viewer │ Program │ Erase │ Log │
└───────────────────────────────┬──────────────────────────────────────┘
                                │  uses
┌───────────────────────────────▼──────────────────────────────────────┐
│ Session / Operations  (core/flasher)                                  │
│   connect · read · erase(plan) · program(image) · verify · go         │
│   progress events · AbortSignal cancel · erase planner                │
└───────────────────────────────┬──────────────────────────────────────┘
                                │  Programmer interface
┌──────────────┬────────────────▼──────────────┬───────────────────────┐
│ UART boot    │ USB DFU (DfuSe)               │ ST-LINK v2/v2-1/v3    │
│ AN3155       │ AN3156 / DFU 1.1              │ SWD + flash drivers   │
└──────┬───────┴──────────────┬────────────────┴──────────┬────────────┘
       │ ByteTransport        │ USBDevice                 │ USBDevice
┌──────▼───────┐   ┌──────────▼─────────┐        ┌────────▼───────────┐
│ Web Serial   │   │ WebUSB             │        │ WebUSB             │
│ (+Simulator) │   │                    │        │                    │
└──────────────┘   └────────────────────┘        └────────────────────┘
        Side modules: formats/ (hex, srec, elf, bin → MemoryImage)
                      targets/ (device DB: PID → family, flash layout)
```

### Source layout

```
src/
  core/
    util/        bytes, errors, logger, progress, abort helpers
    formats/     MemoryImage + parsers (ihex, srec, elf, bin) + writers (ihex, bin)
    targets/     device database (AN2606 PIDs), flash geometry, erase planner
    transport/   SerialTransport (Web Serial), buffered reader with timeouts
    protocols/
      uart/      AN3155 bootloader client + simulated bootloader (tests & demo)
      dfu/       DFU 1.1 / DfuSe client, descriptor + memory-layout parser
      stlink/    ST-LINK USB protocol, SWD memory access, per-family flash drivers
    flasher/     Programmer interface, adapters per protocol, Operations
  ui/            React components & hooks (no protocol logic here)
```

Rule: `core/` never imports from `ui/` and never touches the DOM, so it can be
unit-tested in Node and reused (e.g. in a CLI or a native-agent build).

## 4. Key interfaces

```ts
interface Programmer {
  readonly kind: 'uart' | 'dfu' | 'stlink' | 'sim';
  connect(log): Promise<TargetInfo>;   // identify chip, flash geometry
  disconnect(): Promise<void>;
  read(addr, len, progress?, signal?): Promise<Uint8Array>;
  massErase(): Promise<void>;
  eraseSectors(indices: number[], progress?, signal?): Promise<void>;
  write(addr, data, progress?, signal?): Promise<void>;
  go?(addr): Promise<void>;            // run / reset
  readoutUnprotect?(): Promise<void>;
}
interface TargetInfo { name, family, pid?, bootloaderVersion?, flash: FlashGeometry, ... }
interface FlashGeometry { base, size, sectors: {index, address, size}[] }
```

`Operations.program(image, opts)` is generic: plan erase → erase → write in chunks →
verify (read back + compare) → optional go. Every protocol gets the same
behaviour, progress reporting and cancellation for free.

## 5. Protocol notes

### 5.1 UART bootloader (AN3155) — Web Serial
* 8 data bits, **even parity**, 1 stop; sync byte `0x7F` → ACK `0x79` / NACK `0x1F`.
* Commands: Get `00`, GetVersion `01`, GetID `02`, Read `11`, Go `21`, Write `31`,
  Erase `43`, ExtErase `44`, WriteUnprotect `73`, ReadoutProtect `82`, ReadoutUnprotect `92`.
* Each command byte is sent with its complement; addresses with XOR checksum.
* Max 256 bytes per read/write; write length padded to multiple of 4 with `0xFF`.
* Optional **auto boot entry** via DTR/RTS (`setSignals`): RTS→BOOT0, DTR→NRST
  (same convention as `stm32flash -i`). Polarity selectable.
* Flash size read from the device's flash-size register; geometry from device DB.

### 5.2 USB DFU (DfuSe, AN3156) — WebUSB
* System bootloader enumerates as `0483:df11`, interface class `FE/01`.
* Memory layout from alt-setting string: `@Internal Flash /0x08000000/04*016Kg,01*064Kg,07*128Kg`.
* `wTransferSize` from DFU functional descriptor (read raw config descriptor).
* DfuSe commands in DNLOAD block 0: `21 addr` set pointer, `41 addr` erase page,
  `41` mass erase, `92` read-unprotect. Data blocks start at wBlockNum 2.
* Every DNLOAD is followed by GETSTATUS polling honouring `bwPollTimeout`.
* Leave DFU: set pointer, zero-length DNLOAD, GETSTATUS → manifest → reset.

### 5.3 ST-LINK (SWD) — WebUSB
* USB `0483:3748` (V2), `374B/3752` (V2-1), `374E/374F/3753/3754/3757` (V3).
* 16-byte command blocks on bulk OUT, replies on bulk IN.
* Enter SWD, read DBGMCU_IDCODE (`0xE0042000` / `0x40015800` for M0) → device DB.
* Halt core via DHCSR, program through flash-controller registers directly:

| Driver | Families | Program unit |
|--------|----------|--------------|
| `f0f1f3` | F0, F1, F3 | 16-bit (needs ST-LINK WRITEMEM_16BIT: V2 ≥ J26, any V3) |
| `f2f4f7` | F2, F4, F7 | 32-bit, sector erase (PSIZE=x32) |
| `g0g4l4wb` | G0, G4, L4, WB, WL | 64-bit double word, page erase |
| `h7` | H72x/73x, H74x/75x, H7A3/B3/B0 | 256-bit (H7A/B: 128-bit) flash word, sector erase, per-bank registers |

H7 notes: bank 2 always starts at `0x08100000`, so 1 MB dual-bank parts have a hole
that the geometry models (writes into it are refused). Each flash word goes in its own
transfer and QW is polled before the next, so the write buffer can never overflow;
all-`0xFF` words are skipped. The core is reset-halted first so caches are off.

Connection options (Connection panel, saved per browser):

* **SWD clock.** Set before ENTER_SWD. V2 (firmware J22 or later) takes SWD_SET_FREQ (`0xF2 0x43`)
  with a divisor from a fixed table (4 MHz … 5 kHz); V3 lists its rates with GET_COM_FREQ
  (`0xF2 0x62`) and takes SET_COM_FREQ (`0xF2 0x61`, kHz). The nearest rate at or below the
  request is used; older V2 firmware keeps its default and the log says so.
* **Connect under reset.** NRST low (DRIVE_NRST `0xF2 0x3C`) → ENTER_SWD → DHCSR debug enable
  + halt → DEMCR.VC_CORERESET → NRST high → check S_HALT → clear VC_CORERESET. The core stops
  at the reset vector before firmware can sleep or remap the SWD pins. Needs NRST wired to the probe.

Others (L0/L1, U5, L5) → use UART or DFU; new drivers plug in via
`FlashDriver` without changing anything else.

## 5b. Option bytes

`targets/option-bytes.ts` describes each family's option bytes as named registers
(the values the chip stores) and the fields inside them. Interfaces only read and write
those registers; decoding, editing and checking are shared.

| Family | Registers | ST-LINK write | UART write |
|---|---|---|---|
| F0 / F3 | 8 bytes + complements at 0x1FFFF800 | OPTER, OPTPG, then OBL_LAUNCH (chip resets) | WRITE MEMORY (bootloader resets) |
| F1 | same | OPTER, OPTPG; applies after reset | WRITE MEMORY (bootloader resets) |
| F2 / F4 / F7 | FLASH_OPTCR | OPTKEYR, OPTSTRT; applies after reset | not yet |
| G0 / G4 / L4 | FLASH_OPTR | KEYR + OPTKEYR, OPTSTRT, OBL_LAUNCH | not yet |

Safety rules, enforced in `planObWrite` before anything is written:
* RDP level 2 is never written, and RDP only takes the standard level-0/1 values.
* A write starts from the values read and may only change bits of known fields.
* Lowering RDP (mass erase), raising it, boot-configuration changes, new write
  protection and NRST-as-GPIO each produce a warning shown in the confirm dialog.

Not covered yet: WRP/PCROP registers on G0/G4/L4, F42x OPTCR1, F7 boot addresses,
DFU option-byte alt setting, UART for F2/F4/F7/G/L families, H7/L0/L1/L5/U5/WB/WL.

## 5c. SWO trace

SWO capture needs no debug server. The ST-LINK samples the SWO pin itself, and the page reads
the bytes over WebUSB.

```
SwoView ─ start ─► StlinkSwo (protocols/stlink/swo.ts)
                    1. TPIU/ITM/DWT register writes over SWD (DD-SWOV commandGen)
                    2. START_TRACE_RX (0xF2 0x40, baud) → resume or reset the core
                    3. loop: GET_TRACE_NB (0xF2 0x42) → bulk IN on the trace endpoint
                       (EP 3 on V2, EP 2 on V2-1/V3)
         ◄─ bytes ─ SwoSession (swo/session.ts): TPIU deformatter → ITM decoder → lines + stats
```

* The decoders (`swo/itmDecoder.ts`, `tpiuDeformatter.ts` …) are copied from DD-SWOV; see
  `src/core/swo/README.md` for provenance and how to keep them in sync.
* `StLink` serialises command/response pairs with a lock, so SWO polling can run while
  the flash tabs use the probe.
* `resetHalt` / `resetRun` keep DEMCR.TRCENA, so a reset does not switch trace off.
* Limits: ST-LINK/V2 and V2-1 capture up to 2 MHz, V3 up to 24 MHz. H7 (separate SWO unit)
  and Cortex-M0/M0+ (no SWO) are not supported. The TPIU prescaler must hit the
  baud within 3%, otherwise start is refused.
* The Simulator offers a simulated ITM stream so the tab works without hardware.

Number ports (int/uint/hex/float32) and `key=value` text are plotted with the shared live plot (see 5d).

**Profiler** (`swo/profile.ts`, `ui/ProfilePanel.tsx`). `SwoSession` feeds every DWT PC
sample to DD-SWOV's `PcProfiler` and every interrupt event to its `ExceptionProfiler`:

* Interrupt events come from ISR markers on port 31 (DD-SWOV `swo_isr_event()`: enter/exit,
  exception number and DWT_CYCCNT[23:0], unwrapped by `IsrMarkerDecoder`), which are exact and
  never dropped. Hardware exception trace is used only until the first marker arrives, because
  the target drops it when the ITM FIFO is full. Port 31 is decoded even when it is hidden.
* PC sampling is either set up by the firmware or by the tab ("PC sampling", about 1 kHz
  through DD-SWOV `commandGen`).
* Names come from the ELF loaded in the Program tab or the panel: functions from the symbol
  table, IRQ handlers from the vector table (`exceptionName`).
* Trace gaps (ITM overflow, probe overrun) resync the nesting stack so enter/exit pairs are
  never matched across lost data.

Not yet ported from DD-SWOV: Gantt timeline, recording/replay.

## 5d. Serial monitor

The Serial tab is a UART log console. It opens its own Web Serial port, separate from the
UART bootloader connection, so it works with any firmware that prints to a UART.

* `monitor/link.ts` opens the port (baud and format such as 8N1/8E1) and pumps reads. It recovers
  from framing errors and reports an unplugged adapter as a disconnect. The Simulator
  source produces ESP-IDF-style output so the tab works without hardware.
* `monitor/session.ts` splits the byte stream into lines (LF, CR or CRLF; UTF-8 sequences split
  across chunks are kept whole), caps the buffer at 100 000 lines and counts levels and tags.
* `monitor/logline.ts` finds each line's level: ESP-IDF `E (1234) TAG: msg`, Zephyr `<err>`,
  a leading `[ERROR]`/`W:`-style marker, or upper-case keywords such as `ERROR`, `WARN` and `HARDFAULT`.
  ANSI colour codes are removed before matching.
* The view filters by level (click a chip to show or hide it, double-click to show only that level), "Other"
  (lines with no level), tag and regex. "Plain text" shows the raw text with ANSI removed and no
  filters.
* **Reset target** calls `Programmer.resetTarget()` (ST-LINK: lock flash, SYSRESETREQ, TRCENA kept), so
  the boot log is captured without leaving the tab. With the Simulator source it replays the boot banner.
* **Auto-reconnect** (`monitor/reconnect.ts`): when the port disappears, the tab polls
  `navigator.serial.getPorts()` for an already-granted port with the same USB VID:PID and reopens it,
  retrying while Linux briefly holds a new ACM device. Connect reopens the remembered port without
  the picker; "Choose…" picks another. Web Serial gives no serial number, so two identical adapters
  cannot be told apart.
* Send box: ↑/↓ history (`monitor/history.ts`) and one-click saved commands. Baud, format, line
  ending, last port, history and saved commands are kept in localStorage (`ui/persist.ts`).
* **Hex view**: the session keeps the last ~1 MiB of raw bytes in both directions; `monitor/hexrows.ts`
  lays them out as 16-byte rows, starting a new row when the direction changes.
* **Highlight rules** (`monitor/highlight.ts`): regex → colour, first match wins, ANSI ignored.
* **Pause**: every finished line has a sequence number; pausing (by hand, or on the first `E` line
  with "Pause on error") shows lines up to that number while new data keeps arriving.
* **Time column**: clock time or the time since the previous shown line.
* **Record to file** (`monitor/recorder.ts`): File System Access API (Chrome/Edge desktop); lines
  are batched and appended every 500 ms. Same format as Export .txt.
* **DTR/RTS** buttons call `SerialPort.setSignals`; the state starts unknown on each connection, since
  the browser does not report it.
* **Plot** (`monitor/values.ts`, `plot/series.ts`, `ui/LivePlot.tsx`): numbers are taken from every
  received line: `key=value` / `key: value` pairs (named `tag.key` on ESP-IDF lines) or a line of bare
  numbers (Arduino plotter style, `col1…`). Each series is a ring buffer that grows up to 300 000 points (5 min at 1 kHz); the canvas
  draws min/max per pixel column when points are denser than pixels. The SWO tab uses the same panel.
* **Fault decoder** (`monitor/fault.ts`, `ui/FaultPanel.tsx`): a line with HardFault/BusFault/
  UsageFault/MemManage/CFSR starts a dump; following lines join it until two lines in a row have no
  hex number. Registers are read in common print styles, CFSR/HFSR bits are explained, and hints
  point at likely causes (NULL pointer, stack overflow, FPU off …). Addresses get names from the ELF
  symbol table (`swo/elfParser.ts`); the ELF is shared app-wide (`useFlasher().elf`), so one opened
  in the Program tab is used automatically. Symbols only: no source lines (that needs DWARF).

## 6. Windows vs Linux setup

| | Linux | Windows |
|---|---|---|
| Web Serial (UART) | user in `dialout` group | works out of the box (VCP driver) |
| ST-LINK | udev rule (`docs/udev/49-stm32.rules`) | ST-LINK driver (WinUSB-based) — works |
| DFU `0483:df11` | udev rule | needs **WinUSB** driver (Zadig, or STM32CubeProgrammer's STM32Bootloader driver) |
| Browser | Chrome / Chromium / Edge | Chrome / Edge |

The app detects missing APIs and shows these instructions in-page.

## 7. Error handling & safety
* Typed errors (`ProtocolError`, `TimeoutError`, `NackError`, `CancelledError`) with a
  human message shown in the log; raw bytes logged at debug level.
* Every long operation takes an `AbortSignal` (Cancel button).
* Writes outside the detected flash range are refused before anything is erased.
* Readout-unprotect and mass erase require explicit confirmation in the UI.
* Verify-after-program is on by default.

## 8. Testing strategy
* **Unit (Vitest, Node):** parsers (hex/srec/elf/bin round-trips), erase planner,
  device DB, DfuSe layout parsing, checksum/framing.
* **Protocol integration:** the UART client runs against a byte-accurate
  **simulated bootloader** (`protocols/uart/simulator.ts`) through an in-memory
  transport — full connect → erase → program → verify flows in CI.
* **Option bytes:** codec and safety rules unit-tested; the UART path runs against the
  simulator's option area (which loads a bad complement as 0xFF, like the chip); the
  ST-LINK drivers run against register models of the F1, F4 and G0 flash controllers.
* **Flash drivers:** every ST-LINK flash driver (F0/F1/F3, F2/F4/F7, G0/G4/L4, H7) runs against
  a register-level model of its flash controller (`tests/flash-drivers.test.ts`,
  `tests/h7-driver.test.ts`): locks, key sequence, erase targets, program size and alignment,
  dual-bank encodings. Misuse sets the error flags the chip would set.
* **End to end:** `npm run e2e` (`e2e/smoke.mjs`) serves the built site with `vite preview` and
  drives it in headless Chrome against the simulators: connect, program + verify, SWO plot and
  profiler, serial monitor and fault decoder, then offline start from the service worker. CI runs
  it before every deploy and on pull requests.
* **UI demo:** the simulator is selectable as an interface, so the whole UI works
  with no board attached.
* **Hardware matrix (manual):** Nucleo-F103/F411/G071/L476 over ST-LINK, a
  USB-UART adapter on BOOT0, and a DFU-capable F4/F7/G4 board, on Windows and Linux.

## 9. Delivery phases

| Phase | Scope | Status |
|-------|-------|--------|
| 0 | Architecture, scaffold, CI-able tests | done |
| 1 | Formats, device DB, UART bootloader, simulator, full UI | done |
| 2 | USB DFU (DfuSe) | done (needs hardware validation) |
| 3 | ST-LINK SWD + F0/F1/F3, F2/F4/F7, G0/G4/L4/WB drivers | done (F7 tested on hardware; others need hardware validation) |
| 3b | ST-LINK H7 driver (H72x/73x, H74x/75x, H7A3/B3/B0) | done (needs hardware validation) |
| 4a | Option-byte editor: F0/F1/F3 (ST-LINK + UART), F2/F4/F7, G0/G4/L4 (ST-LINK) | done (needs hardware validation) |
| 4 | L0/L1/L5/U5 drivers, more option bytes (WRP on G/L, DFU) | planned |
| 4e | SWD clock selector, connect under reset, installable PWA with offline cache | done (SWD options tested on hardware) |
| 4b | SWO console over ST-LINK (DD-SWOV decoders) | done (tested on an F722) |
| 4c | SWO plotter, DWT profiler (ISR markers, PC sampling), ELF symbols in the SWO tab | done (tested on an F722) |
| 4d | Serial monitor with ESP-IDF-style log levels and a plain-text mode | done |
| 5 | Optional native agent transport (for Firefox / locked-down PCs) | planned |
| 6 | Debug tools over SWD (variable watch, SVD register viewer, fault read-out, mini debugger, RTT), auto re-flash, update links, production mode; see HANDOVER tasks 19–26 | future |
