# STM32 Web Flasher: User Manual

**Program, read, erase, trace and talk to STM32 chips from a browser tab. Nothing to install.**

Version 0.1.0 · Live at <https://itsahsan.me/STM32WebFlasher/>

![The STM32 Web Flasher, waiting for a board](manual/img/01-start.png)

---

## Contents

1. [Hello, chip!](#1-hello-chip)
2. [What you need](#2-what-you-need)
3. [A two-minute tour with no hardware](#3-a-two-minute-tour-with-no-hardware)
4. [Finding your way around](#4-finding-your-way-around)
5. [Connecting to a board](#5-connecting-to-a-board)
6. [Program: put firmware on the chip](#6-program-put-firmware-on-the-chip)
7. [Memory: peek inside the flash](#7-memory-peek-inside-the-flash)
8. [Erase: a clean slate](#8-erase-a-clean-slate)
9. [Option Bytes: the chip's settings](#9-option-bytes-the-chips-settings)
10. [SWO: a live window into your firmware](#10-swo-a-live-window-into-your-firmware)
11. [Serial: the UART monitor](#11-serial-the-uart-monitor)
12. [Live plots](#12-live-plots)
13. [The log panel](#13-the-log-panel)
14. [On a phone or tablet, installed, offline](#14-on-a-phone-or-tablet-installed-offline)
15. [Setup for Windows and Linux](#15-setup-for-windows-and-linux)
16. [Troubleshooting](#16-troubleshooting)
17. [Cheat sheet](#17-cheat-sheet)
18. [What has been tested on real hardware](#18-what-has-been-tested-on-real-hardware)

---

## 1. Hello, chip!

STM32 Web Flasher is a programmer for STM32 microcontrollers that runs entirely in your browser.
It talks to your board over USB through the browser's **WebUSB** and **Web Serial** APIs.
There is no driver bundle, no installer and no account. Open the page, plug in the board, click **Connect**.

What it can do:

| | |
|---|---|
| ⇩ **Program** | Flash `.hex`, `.bin`, `.elf` and `.srec` files, then verify them byte by byte |
| ▦ **Memory** | Read any address range and save it as `.bin` or `.hex` |
| ⌫ **Erase** | Wipe the whole chip or only the sectors you pick, and remove readout protection |
| ⚑ **Option Bytes** | View and edit RDP, watchdog, boot and write-protection settings safely |
| ≋ **SWO** | Watch `printf` output, numbers, plots, interrupt timing and CPU hotspots live over the ST-LINK |
| ⌨ **Serial** | A full UART monitor with log levels, filters, plots, a HardFault decoder and recording |
| ⚙ **Setup** | Wiring, drivers and a support matrix, built into the app |

It speaks four ways to a chip:

* **ST-LINK** (V2, V2-1 on Nucleo and Discovery boards, V3) over SWD. This is the one that does everything, including SWO.
* **UART bootloader**: the ROM bootloader every STM32 has, through any USB-serial adapter.
* **USB DFU**: the ROM bootloader over the chip's own USB port.
* **Simulator**: a pretend chip inside the page, so you can try every button with no hardware at all.

> 💡 **Never used it before?** Jump to [the two-minute tour](#3-a-two-minute-tour-with-no-hardware). It needs nothing but the browser.

---

## 2. What you need

* **A Chromium browser**: Chrome, Edge, Brave, Opera or another Chromium browser, version 89 or later, on **Windows or Linux**.
  Firefox and Safari don't implement WebUSB or Web Serial, so only the Simulator works there.
* **The page served over HTTPS** (the live site is) or from `localhost` if you run it yourself.
* **One of these**, unless you only want to play with the Simulator:
  * an ST-LINK probe, or any Nucleo or Discovery board (they have one built in);
  * a 3.3 V USB-serial adapter (CH340, CP210x, FTDI…) for the UART bootloader;
  * a USB cable to a chip whose bootloader supports DFU.
* **On Linux**, a one-time permission setup; on **Windows**, the right driver for DFU. See [Setup](#15-setup-for-windows-and-linux).

---

## 3. A two-minute tour with no hardware

Let's flash a chip that doesn't exist. Download the demo firmware first:
[`docs/manual/demo-firmware.elf`](manual/demo-firmware.elf) (a tiny 4.5 KB ELF with symbols, made for the simulator).

**Step 1. Connect to the virtual chip.** In the **Connection** panel on the right, pick **Simulator**, keep
*STM32F103C8 (64 KB, legacy erase)* and press **Connect**. The **Target** card fills in, and the header pill turns green.

![Connected to the simulated STM32F103](manual/img/05-connected.png)

**Step 2. Flash it.** On the **Program** tab, drop `demo-firmware.elf` on the dashed box (or press **Browse…**).
Press **Start Programming**. Watch the log: *Erasing… Programming… Verifying… Verify OK*. 🎉

**Step 3. Peek at what you wrote.** Open **Memory**, press **Read**. There's your vector table at `0x08000000`.

**Step 4. Watch the firmware run.** Open **SWO**, tick **PC sampling**, press **Start capture**.
Text and numbers stream in. Press **📈 Plot** for live graphs and **⏱ Profile** to see which interrupts and
functions eat the CPU. The function names come from the ELF you just flashed.

**Step 5. Make it crash (on purpose).** Open **Serial**, set **Source** to *Simulator*, press **Connect**.
Type `fault` in the send box and press Enter. The pretend firmware prints a HardFault dump, and the fault
decoder tells you it died in `uart_printf`, called from `control_loop`, reading a NULL pointer.

That's the whole app in two minutes. Everything you just did works the same way on a real board.

---

## 4. Finding your way around

![The main window with a target connected and a file loaded](manual/img/07-program-done.png)

| Area | What it is |
|---|---|
| **Header** | The app name and a status pill: *Disconnected*, or *Connected · chip name*. On narrow screens, tap the pill to show or hide the connection panel. |
| **Tabs** (left) | Program, Memory, Erase, Option Bytes, SWO, Serial, Setup. On tablets and phones they move to a scrollable bar at the top. |
| **Main area** | The tab you picked. |
| **Connection panel** (right) | Choose the interface, connect and disconnect, and see facts about the chip in the **Target** card. |
| **Progress bar** | The current job and its percentage, or *Idle* / *Done*. A **Cancel** button appears next to it during long jobs. |
| **Log** (bottom) | Everything the app did, with timestamps. See [The log panel](#13-the-log-panel). |

> 💡 The **SWO** and **Serial** tabs keep running when you switch to another tab. Start a capture, go flash
> something, come back: nothing was lost.

---

## 5. Connecting to a board

Pick an interface at the top of the Connection panel, set its options, press **Connect**, and choose your device
in the browser's pop-up. The browser asks once per device; after that it remembers you said yes.

### 5.1 ST-LINK (recommended)

![ST-LINK options](manual/img/02-connection-stlink.png)

Wire **SWDIO**, **SWCLK** and **GND** (and **NRST** if you have it) to the target, or just plug in a Nucleo
or Discovery board. Then:

* **SWD clock**: *Probe default* is right for most setups. Pick a lower speed (480 kHz, 100 kHz…) for long or
  messy wires. Speeds above 4 MHz need an STLINK-V3.
* **Connect under reset (needs NRST)**: holds the chip in reset while attaching, so it stops before your
  firmware runs. Use it when the chip sleeps, has turned its SWD pins into GPIOs, or crashes right after boot.

Once connected, the Target card shows the chip, its flash size and sectors, and the probe's details.

> ⚠️ Connecting over SWD halts the core. Your firmware runs again after you program with **Run after
> programming**, press **⟲ Reset target** on the Serial tab, or press the board's reset button.

### 5.2 UART bootloader

![UART options with auto-enter switched on](manual/img/03-connection-uart.png)

Wire the adapter's **TX to the chip's RX** (usually PA10), **RX to TX** (PA9) and **GND to GND**, at 3.3 V.
Then put the chip in its bootloader: hold **BOOT0 = 1**, press reset, and press **Connect**.

* **Baud rate**: 115200 is a safe start. The bootloader detects the speed by itself.
* **Parity** is fixed at even (8E1); the bootloader insists on it.
* **Auto-enter bootloader (RTS → BOOT0, DTR → NRST)**: wire RTS to BOOT0 and DTR to NRST and the app enters
  the bootloader for you, with no button presses. If your board's transistors invert the signals, tick
  **Invert BOOT0** or **Invert reset**.

### 5.3 USB DFU

![USB DFU hint](manual/img/04-connection-dfu.png)

Set BOOT0 = 1, reset the chip and plug its USB port into the computer. It appears as
**"STM32 BOOTLOADER"** (USB ID 0483:df11). Only chips with USB in their ROM bootloader can do this
(F0x2, F07x, F2, F4, F7, G0B1, G4, H7, L4 and others). On Windows it needs the WinUSB driver: see
[Setup](#15-setup-for-windows-and-linux).

### 5.4 Simulator

A byte-accurate model of the UART bootloader that lives in the page. Choose a **Virtual target**:

| Virtual target | Good for trying |
|---|---|
| STM32F103C8 (64 KB, legacy erase) | Everything: program, read, erase, option bytes, SWO, profiler |
| STM32G071RB (128 KB, extended erase) | The newer extended-erase command and 2 KB pages |
| STM32F103C8 (readout-protected) | What a locked chip looks like, and removing the lock |

The simulated chip also streams fake SWO data, and the Serial tab has its own simulated device.

---

## 6. Program: put firmware on the chip

![A loaded ELF, with its segments and contents](manual/img/06-program-loaded.png)

1. **Load a file**: drop it on the dashed box or press **Browse…**. Supported formats:
   * Intel HEX (`.hex`, `.ihex`)
   * Motorola S-record (`.srec`, `.s19`, `.s28`, `.s37`, `.mot`)
   * ELF (`.elf`, `.axf`, `.out`)
   * raw binary (`.bin`). For these, a **Start address** box appears; it defaults to `0x08000000`.
2. **Check the File card**: format, size, address range, entry point, and the **Erase plan** (how many
   sectors will be erased). The segment table lists each block of the file. If the file reaches outside the
   chip's flash, the plan says *⚠ file extends outside flash*. The **File contents** hex dump shows exactly
   what will be written.
3. **Pick options**:
   * **Erase before programming**: *Only sectors used by the file* (fast, keeps the rest), *Full chip erase*
     (asks first), or *Skip erase* (only if you erased already).
   * **Verify after programming**: reads everything back and compares. Leave it on.
   * **Run after programming**: starts your firmware when done. Over UART or DFU this leaves the bootloader,
     so reconnect before the next job.
4. Press **Start Programming** and watch the progress bar.

> 💡 **ELF files do double duty.** When you load an ELF here, its symbols are remembered and the SWO profiler
> and the Serial fault decoder use them to show function names, with no extra steps.

---

## 7. Memory: peek inside the flash

![Reading the start of flash in 32-bit view](manual/img/09-memory.png)

* Type an **Address** and a **Size** (hex like `0x400` or decimal like `1024`; up to 16 MB), then press **Read**.
* **Whole flash** fills in the full flash range for you. On dual-bank chips it selects bank 1 and tells you
  how to read bank 2.
* **8-bit / 32-bit** switches the dump between bytes and little-endian words. The ASCII column is on the right.
* **Save .bin** or **Save .hex** downloads what you read, named after its address and size.

---

## 8. Erase: a clean slate

![Picking sectors to erase](manual/img/10-erase.png)

Every flash sector of the chip is shown as a tile with its number, address and size.

* **Full chip erase**: wipes everything (asks first).
* Tick tiles, then **Erase selected (n)**. **Select all** / **Select none** toggles every tile.

### Removing readout protection

If the chip is locked (RDP level 1), reading it fails and a **Danger zone** card appears on this tab
(over the UART bootloader or USB DFU):

![The danger zone on a readout-protected chip](manual/img/21-erase-rdp.png)

**Remove readout protection** sets RDP back to level 0. The chip **mass-erases itself** as part of this;
that is how STM32 protects your code. The app asks before doing it.

---

## 9. Option Bytes: the chip's settings

![Option bytes, with one change waiting to be applied](manual/img/11-option-bytes.png)

Option bytes are the chip's non-volatile settings: readout protection, watchdog mode, reset behaviour in
low-power modes, boot options, write protection and a couple of user bytes.

1. Press **Read option bytes**. Nothing is ever written until you press Apply.
2. Change what you need. Fields are grouped (*Protection*, *Reset and watchdog*, *Boot*, *Power*, *Memory*,
   *User data*) and each one explains itself in plain words. Changed rows are highlighted and marked with a dot.
3. Press **Apply (n)**. A confirmation lists every change (`WDG_SW: 1 → 0` and so on) plus any warnings.
   **Revert** throws your edits away.

After writing, the chip resets so the new values take effect. Depending on the chip and interface the app
reconnects by itself, asks you to reconnect, or tells you the values apply after the next power cycle.

Safety rails:

* **RDP level 2 is never offered.** It locks the chip permanently, forever. No undo.
* Setting RDP from 1 back to 0 erases the flash, and the app warns you first.
* Bits the app doesn't list are written back exactly as they were read.

Supported over **ST-LINK** for F0, F1, F2, F3, F4, F7, G0, G4 and L4, and over **UART** for F0, F1 and F3.

---

## 10. SWO: a live window into your firmware

SWO (Serial Wire Output) is a one-pin trace output on Cortex-M3/M4/M7 chips. Your firmware writes to
**ITM stimulus ports** (32 little mailboxes), and the ST-LINK carries it to the browser at up to 2 Mbaud
(24 MHz on V3). It's like `printf` over UART, but faster, and it doesn't use up a UART.

![SWO capture with text and number ports](manual/img/12-swo.png)

### 10.1 Getting data out of your firmware

* **Wiring**: the chip's SWO pin (PB3 on most STM32s) goes to the ST-LINK's SWO input. Nucleo and Discovery
  boards already have this wired.
* **Firmware**: send text with `ITM_SendChar()` (retarget `printf` to it), or write 8/16/32-bit values to any
  stimulus port with `ITM->PORT[n].u32 = value;`.
* Not available on Cortex-M0/M0+ parts (F0, G0, C0, L0) or, for now, on H7.

### 10.2 Starting a capture

* **CPU clock (MHz)**: the real core clock (HCLK). The app reads it from the chip when you connect, and
  **Detect** reads it again. If the clock comes from a crystal, an **HSE (MHz)** box appears: enter your crystal
  frequency. A wrong clock gives garbage or silence, because SWO speed is derived from it.
* **SWO baud**: 2,000,000 is a good default for ST-LINK/V2.
* **Set up SWO on the target**: the app configures the TPIU, ITM and DWT for you. Untick it only if your
  firmware sets them up itself.
* **ITM timestamps**: exact on-chip timing for every message.
* **PC sampling**: samples the program counter about 1000 times a second, for the profiler's hotspot table.
* **Reset target on start**: restarts the firmware so you catch its very first messages.

Press **Start capture**. Press **Stop** when done.

### 10.3 Reading the stream

* **Port types**: every port that has sent data gets a `P0`, `P1`… selector. Show it as **text**, **int**,
  **uint**, **hex**, **float32**, or **hide** it. The small number next to each is its message count.
  **+ port** sets up a port before its first message arrives.
* **All / Port n** tabs filter the view to one port.
* **Filter (regex)** keeps only matching lines, for example `error|warn`.
* **Time** shows or hides the timestamp column; **Follow** keeps the newest line in view.
* **Clear** empties the view; **Export .txt** saves the whole capture.
* The **status line** at the bottom shows bytes, rate and packets, plus three health counters that should stay at **0**:
  * *overflows*: the chip produced data faster than SWO could send it;
  * *probe overruns*: the ST-LINK's buffer filled up;
  * *sync losses*: the stream lost framing.

  If they climb, send less, raise the baud or turn off timestamps.

### 10.4 Plot

**📈 Plot** graphs every number port (int, uint, hex, float32) plus any `key=value` pairs printed as text.
See [Live plots](#12-live-plots).

![Plotting a text value and two number ports](manual/img/13-swo-plot.png)

### 10.5 Profiler

**⏱ Profile** answers two questions: *which interrupts take how long?* and *where does the CPU spend its time?*

![The profiler: interrupt timing and hotspots with function names](manual/img/14-swo-profile.png)

* **Interrupts**: count, average, min, max and CPU share for every handler. The most precise source is
  **ISR markers**: call `SWO_ISR_ENTER()` and `SWO_ISR_EXIT()` at the start and end of a handler. They come from
  `swo_trace.h` in [DD-SWOV](https://github.com/its-ahsanhabib/DD-SWOV) and write to port 31.
  Without markers, the profiler falls back to the core's own exception trace.
* **Hotspots**: tick **PC sampling** before starting. Each function gets a sample count, a CPU share and a
  bar, along with how much time the core spent asleep.
* **Load ELF / Change ELF…** gives it symbols for function and handler names. An ELF loaded on the Program
  tab is used automatically.
* **Reset** starts the statistics over without stopping the capture.

---

## 11. Serial: the UART monitor

A serial monitor that understands logs. Any USB-serial adapter works, and so does the ST-LINK's virtual COM port
on Nucleo boards. It runs on its own: you don't need to be connected in the Connection panel.

![The serial monitor with coloured log levels](manual/img/15-serial.png)

### 11.1 Connecting

* **Source**: *Serial port* or *Simulator* (a pretend firmware that prints ESP-IDF style logs).
* **Baud** (9600 up to 2,000,000) and **Format** (8N1, 8E1, 8O1, 8N2, 7E1).
* **Connect** reopens your last port if it's plugged in, otherwise asks. **Choose…** picks a different one.
* **Auto-reconnect**: when the board disappears (unplugged, reset into a new USB device) the monitor waits and
  reopens it as soon as it's back. **Stop waiting** cancels.
* **⟲ Reset target**: if an ST-LINK is connected in the Connection panel, this resets the chip through it and
  keeps listening, so you capture the boot log from the very first line.
* **DTR / RTS**: toggle the modem lines. Many boards use them for reset or boot mode.

### 11.2 Reading logs

* **Level buttons**: *Error*, *Warn*, *Info*, *Debug*, *Verbose* (with live counts). Click to show or hide a level;
  **double-click** to show only that level. **Other** covers lines without a level.
  The levels are recognised in `E (1234) tag: message` style lines, as printed by ESP-IDF and similar loggers.
* **All tags** filters by component tag (`adc`, `net`, `sensor`…), with a count for each.
* **Search (regex)** keeps matching lines only.
* **Time**: *Clock*, *Δ since previous* (great for spotting slow steps), or *Off*.
* **Follow** keeps the newest line in view. **⏸ Pause** freezes the view while data keeps arriving;
  **▶ Resume** catches up.
* **Pause on error** freezes the view at the first error so it can't scroll away.
* **Plain text** shows the raw text without levels, colours or filters. ANSI colours from your firmware are shown
  as colours otherwise.

### 11.3 Highlight rules

**Highlight** lets you colour lines that match your own patterns. Type a regex such as `timeout|link down`,
choose a colour and press **Add**. Matching lines get a coloured bar and background; the first matching rule wins.
Rules are saved in the browser.

![A highlight rule marking timeouts and link drops](manual/img/17-serial-highlight.png)

### 11.4 Hex view

**Hex** shows the raw bytes, received (RX) and sent (TX), as hex and ASCII, with timestamps. It's perfect for
binary protocols. It keeps the last 1 MiB.

![The hex view](manual/img/18-serial-hex.png)

### 11.5 HardFault decoder

When your firmware prints a Cortex-M fault dump (registers like `PC = 0x…`, `LR = 0x…`, `CFSR = 0x…`), the
**⚠ Fault** button lights up with a count. Open it to get the dump explained:

![A decoded HardFault with symbol names](manual/img/19-serial-fault.png)

* where it died (`PC` → function + offset) and who called it (`LR`);
* what happened, in words: every set bit of CFSR and HFSR is explained (*precise data bus error*,
  *escalated to HardFault*…);
* the bad address (BFAR/MMFAR), with a hint like *looks like a NULL pointer plus a field offset*;
* other code addresses found in the stack words, which are possible callers;
* the raw dump, folded away.

Names come from the ELF (from the Program tab, or **Change ELF…**). **Paste a dump…** decodes a fault you
copied from somewhere else.

### 11.6 Plot, record, export

* **📈 Plot** graphs numbers from the log: `key=value` pairs (`temp=23.5`, `adc: ch0=2197`) or lines of bare
  numbers. See [Live plots](#12-live-plots).

  ![Plotting two ADC channels straight from the log](manual/img/16-serial-plot.png)

* **● Record…** writes every line to a file on disk as it arrives, for overnight runs. Press **■ Stop recording**
  to finish. This needs desktop Chrome or Edge.
* **Clear** empties the view; **Export .txt** saves what's in the buffer.

### 11.7 Sending

* Type in the box at the bottom and press **Enter** or **Send**. **↑ / ↓** walks through your history.
* The line-ending selector (CRLF, LF, CR or None) is added to everything you send.
* **+ Save command** turns the current (or last) command into a one-click button with a label you choose.
  Saved buttons sit in the **Saved:** row and are kept between visits. **×** removes one.

---

## 12. Live plots

The SWO and Serial tabs share the same plot panel.

* **Window**: 5 s, 10 s, 30 s, 1 min, 5 min or *All*.
* **Pause**: freeze the picture while data keeps coming; un-pause to jump back to live.
* **Clear** starts fresh; **CSV** downloads the shown series.
* **Series: n of m**: pick which series are drawn, with a search box and *All / None* for long lists. Click
  **×** on a legend entry to hide it. Each legend entry shows its latest value.
* Hover over the chart to read values.

---

## 13. The log panel

![The log after a successful program and verify](manual/img/08-log.png)

* Every action is logged with a timestamp. Successes are green, warnings yellow, errors red.
* **Verbose** adds the low-level detail (protocol commands, retries). Turn it on before reproducing a problem.
* **Save** downloads the log as a text file, which is the best thing to attach to a bug report.
* **Clear** empties it; **▾ Hide / ▴ Show** folds the panel away for more room (remembered between visits).

---

## 14. On a phone or tablet, installed, offline

The layout adapts to the screen:

* **Tablets**: tabs move to a bar along the top, and the connection panel sits above the page. It folds away
  once you're connected; tap the status pill to bring it back.
* **Phones**: the same, with larger touch targets. Wide tables scroll inside their cards, and the page never
  scrolls sideways.

| Tablet | Phone | Phone, serial monitor |
|---|---|---|
| ![Tablet layout](manual/img/22-tablet.png) | ![Phone layout](manual/img/23-phone.png) | ![Serial monitor on a phone](manual/img/24-phone-serial.png) |

> 📱 Desktop Chrome and Edge are what has been tested with real hardware. On a phone, the layout is there for
> the Simulator and for a quick look; USB access depends on the phone's browser.

**Install it as an app**: in Chrome or Edge, click the install icon in the address bar (or *menu → Install
STM32 Web Flasher*). It opens in its own window like a desktop program.

**Offline**: once you've opened the page, it works without internet. Handy in a lab with no Wi-Fi. When a
new version is published, it arrives the next time you're online and reload.

---

## 15. Setup for Windows and Linux

The **Setup** tab inside the app has all of this, plus the ST-LINK support matrix.

![The Setup tab](manual/img/20-setup.png)

### Linux

1. Serial ports: add yourself to the `dialout` group, then log out and back in.
   ```bash
   sudo usermod -aG dialout $USER
   ```
2. USB (ST-LINK and DFU): install the udev rule from the repository
   ([`docs/udev/49-stm32.rules`](udev/49-stm32.rules)), then re-plug the device.
   ```bash
   sudo cp docs/udev/49-stm32.rules /etc/udev/rules.d/
   sudo udevadm control --reload-rules && sudo udevadm trigger
   ```
3. If **ModemManager** grabs your USB-serial adapter (the port is "busy" for a few seconds after plugging in),
   stop or remove it.

### Windows

* **UART**: the adapter's normal COM-port driver (CH340, CP210x, FTDI, ST-LINK VCP).
* **ST-LINK**: ST's ST-LINK USB driver (STSW-LINK009). It is WinUSB-based, so the browser can use it.
* **USB DFU**: the browser needs the **WinUSB** driver on "STM32 BOOTLOADER". Install it with Zadig (select the
  device → WinUSB → Replace driver), or use the WinUSB-based driver that ships with recent STM32CubeProgrammer.

### Entering the ROM bootloader (UART and DFU)

Set **BOOT0 = 1** (and BOOT1 = 0 on F1/F2/F4), then reset the chip. With the UART auto-enter wiring
(RTS → BOOT0, DTR → NRST), the app does this for you.

---

## 16. Troubleshooting

| Symptom | Try this |
|---|---|
| The **Connect** pop-up lists no device | Linux: udev rule and `dialout` group (see Setup). Windows: driver. Try another USB cable; some only carry power. |
| *"This browser does not support…"* | Use Chrome or Edge on desktop. Firefox and Safari can only run the Simulator. |
| ST-LINK connects but can't find the chip | Check SWDIO, SWCLK and GND, and that the target is powered. Lower the **SWD clock**. Tick **Connect under reset** and wire NRST. |
| UART: *No response from bootloader* | BOOT0 must be 1 during reset. TX and RX crossed? GND shared? Try 57600 baud. |
| *Memory read refused… readout-protected* | The chip has RDP level 1. Remove it on the Erase tab (this erases the chip). |
| SWO shows garbage | Wrong **CPU clock**: press **Detect**, or set the HSE frequency. |
| SWO shows nothing | Is SWO wired (PB3)? Does the firmware write to ITM? Is **Set up SWO on the target** ticked? M0/M0+ chips have no SWO. |
| *probe overruns* or *overflows* climb | Send less data, use a higher SWO baud, or turn off ITM timestamps. |
| Profiler: *No PC samples* | Tick **PC sampling** before **Start capture** (it needs **Set up SWO on the target**). |
| Profiler shows addresses, not names | Load the firmware's ELF on the Program tab or with **Load ELF**. |
| Serial port is "busy" | Another program (a terminal, an IDE, ModemManager) has it open. Close it. |
| After **Run after programming**, the next job fails | Over UART and DFU the chip left the bootloader. Put it back (BOOT0 + reset) and reconnect. |

Still stuck? Tick **Verbose** in the log, reproduce the problem, press **Save**, and open an issue on
[GitHub](https://github.com/its-ahsanhabib/STM32WebFlasher/issues) with the log attached.

---

## 17. Cheat sheet

| I want to… | Do this |
|---|---|
| Try the app without a board | Simulator → Connect, drop `demo-firmware.elf` on Program |
| Flash a raw `.bin` | Load it, set **Start address**, Start Programming |
| Back up a chip | Memory → **Whole flash** → Read → **Save .hex** |
| See `printf` without a UART | SWO → Start capture, firmware uses `ITM_SendChar` |
| Find the CPU hog | SWO → tick **PC sampling** → Start → **⏱ Profile** |
| Catch the boot log | Serial → Connect → **⟲ Reset target** (needs ST-LINK connected) |
| Only see errors | Serial → double-click **Error** |
| Never miss a crash | Serial → tick **Pause on error**; the **⚠ Fault** decoder does the rest |
| Log overnight | Serial → **● Record…** |
| Graph a sensor | Print `temp=23.5` and press **📈 Plot** |
| Re-send a command often | Type it → **+ Save command** |
| Get more room | Log → **▾ Hide** |

---

## 18. What has been tested on real hardware

| Board / chip | Probe or adapter | Tested | Result |
|---|---|---|---|
| STM32F722RET6 | ST-LINK/V2-1 V2J48 (Nucleo) | Connect, program + verify, reset/run | OK |
| STM32F722RET6 | ST-LINK/V2-1 V2J48 | SWD clock 4 MHz / 480 kHz / 100 kHz, connect under reset | OK |
| STM32F722RET6 | ST-LINK/V2-1 V2J48 | SWO at 2 Mbaud with no lost data, clock detection, profiler with ISR markers and PC sampling | OK |
| STM32F722RET6 | ST-LINK/V2-1 VCP | Serial monitor at 115200, reset target from the tab | OK |

Everything else (USB DFU, the UART bootloader on real chips, STLINK-V3, option-byte writes, and the
ST-LINK flash drivers for other families) is written to ST's reference manuals and checked against simulators
and register models, but has not yet run on real hardware. If you try it on another board, a report (with a
verbose log) is very welcome.

---

*Screenshots in this manual were taken with the built-in simulators. To regenerate them after a UI change, run
`npm run build && npm run manual:shots`.*
