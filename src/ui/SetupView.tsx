import { isWebSerialSupported } from '../core/transport/serial';
import { isWebUsbSupported } from '../core/protocols/dfu/dfu';

const UDEV = `# /etc/udev/rules.d/49-stm32.rules
# ST-LINK V2 / V2-1 / V3
SUBSYSTEMS=="usb", ATTRS{idVendor}=="0483", ATTRS{idProduct}=="3748", MODE="0666", TAG+="uaccess"
SUBSYSTEMS=="usb", ATTRS{idVendor}=="0483", ATTRS{idProduct}=="374b", MODE="0666", TAG+="uaccess"
SUBSYSTEMS=="usb", ATTRS{idVendor}=="0483", ATTRS{idProduct}=="3752", MODE="0666", TAG+="uaccess"
SUBSYSTEMS=="usb", ATTRS{idVendor}=="0483", ATTRS{idProduct}=="374e", MODE="0666", TAG+="uaccess"
SUBSYSTEMS=="usb", ATTRS{idVendor}=="0483", ATTRS{idProduct}=="374f", MODE="0666", TAG+="uaccess"
SUBSYSTEMS=="usb", ATTRS{idVendor}=="0483", ATTRS{idProduct}=="3753", MODE="0666", TAG+="uaccess"
SUBSYSTEMS=="usb", ATTRS{idVendor}=="0483", ATTRS{idProduct}=="3754", MODE="0666", TAG+="uaccess"
SUBSYSTEMS=="usb", ATTRS{idVendor}=="0483", ATTRS{idProduct}=="3757", MODE="0666", TAG+="uaccess"
# STM32 system bootloader in DFU mode
SUBSYSTEMS=="usb", ATTRS{idVendor}=="0483", ATTRS{idProduct}=="df11", MODE="0666", TAG+="uaccess"`;

export function SetupView() {
  const serial = isWebSerialSupported();
  const usb = isWebUsbSupported();
  const secure = typeof window !== 'undefined' && window.isSecureContext;
  return (
    <div className="view prose">
      <h2>Setup & compatibility</h2>
      <table className="compat">
        <tbody>
          <tr><td>Web Serial (UART)</td><td className={serial ? 'ok' : 'bad'}>{serial ? 'available' : 'missing'}</td></tr>
          <tr><td>WebUSB (ST-LINK, DFU)</td><td className={usb ? 'ok' : 'bad'}>{usb ? 'available' : 'missing'}</td></tr>
          <tr><td>Secure context (HTTPS / localhost)</td><td className={secure ? 'ok' : 'bad'}>{secure ? 'yes' : 'no'}</td></tr>
        </tbody>
      </table>
      <p>Use <b>Chrome</b>, <b>Edge</b> or another Chromium browser (v89+) on Windows or Linux. Firefox and Safari do not implement these APIs.</p>

      <h3>Linux</h3>
      <ol>
        <li>Serial: add yourself to the <code>dialout</code> group: <code>sudo usermod -aG dialout $USER</code>, then log out and in.</li>
        <li>USB: install the udev rule below (also in <code>docs/udev/49-stm32.rules</code>), then <code>sudo udevadm control --reload-rules && sudo udevadm trigger</code> and re-plug.</li>
        <li>If <code>ModemManager</code> grabs your USB-UART adapter, stop or remove it.</li>
      </ol>
      <pre>{UDEV}</pre>

      <h3>Windows</h3>
      <ul>
        <li><b>UART</b>: works with the adapter's normal COM-port driver (CH340, CP210x, FTDI, ST-LINK VCP).</li>
        <li><b>ST-LINK</b>: install ST's ST-LINK USB driver (STSW-LINK009) — it is WinUSB based, so the browser can use it.</li>
        <li><b>USB DFU</b>: the browser needs the <b>WinUSB</b> driver on “STM32 BOOTLOADER”. Install it with Zadig (select the device → WinUSB → Replace driver), or use the WinUSB-based driver that ships with recent STM32CubeProgrammer.</li>
      </ul>

      <h3>Entering the system bootloader (UART / DFU)</h3>
      <ul>
        <li>Set <b>BOOT0 = 1</b> (and BOOT1 = 0 on F1/F2/F4), then reset the chip.</li>
        <li>UART: connect adapter TX→MCU RX (usually PA10), RX→MCU TX (PA9), GND↔GND. 3.3 V levels.</li>
        <li>DFU: only on parts with USB in the bootloader (F0x2, F07x, F2, F4, F7, G0B1, G4, H7, L4, …), via PA11/PA12.</li>
        <li>Auto-enter: wire adapter RTS→BOOT0 and DTR→NRST and enable it in the UART options.</li>
      </ul>

      <h3>SWO trace</h3>
      <ul>
        <li>Wire the target's SWO pin (PB3 on most STM32) to the ST-LINK SWO input. Nucleo and Discovery boards already have it wired to the on-board ST-LINK.</li>
        <li>Enter the real CPU clock (HCLK). The TPIU divides it down to the SWO baud, so a wrong clock gives garbage or nothing.</li>
        <li>Leave "Set up SWO on the target" on unless your firmware configures TPIU/ITM itself. Firmware must still write to the ITM ports (for example <code>ITM_SendChar</code> for printf).</li>
        <li>ST-LINK/V2 and V2-1 capture up to 2 MHz, STLINK-V3 up to 24 MHz. Not available on Cortex-M0/M0+ parts (F0, G0, C0, L0) or on H7 yet.</li>
      </ul>

      <h3>ST-LINK support matrix</h3>
      <table className="compat">
        <thead><tr><th>Family</th><th>Read</th><th>Erase / Program</th></tr></thead>
        <tbody>
          <tr><td>F0, F1, F3</td><td className="ok">yes</td><td className="ok">yes (V2 firmware ≥ J26 or V3)</td></tr>
          <tr><td>F2, F4, F7</td><td className="ok">yes</td><td className="ok">yes (3.3 V target)</td></tr>
          <tr><td>G0, C0, G4, L4, WB, WL</td><td className="ok">yes</td><td className="ok">yes</td></tr>
          <tr><td>H7 (H72x/73x, H74x/75x, H7A3/B3/B0)</td><td className="ok">yes</td><td className="ok">yes (word-by-word, slower than UART/DFU)</td></tr>
          <tr><td>L0, L1, L5, U5</td><td className="ok">yes</td><td className="bad">planned — use UART/DFU</td></tr>
        </tbody>
      </table>
    </div>
  );
}

export { UDEV };
