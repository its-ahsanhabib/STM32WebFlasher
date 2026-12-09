import { useState } from 'react';
import { Flasher } from './useFlasher';
import { InterfaceKind } from '../core/flasher/types';
import { UartProgrammer } from '../core/flasher/uart-programmer';
import { DfuProgrammer } from '../core/flasher/dfu-programmer';
import { StlinkProgrammer } from '../core/flasher/stlink-programmer';
import { requestSerialPort, SerialTransport, isWebSerialSupported } from '../core/transport/serial';
import { requestDfuDevice, isWebUsbSupported } from '../core/protocols/dfu/dfu';
import { requestStLink } from '../core/protocols/stlink/stlink';
import { usePersistent } from './persist';
import { SimulatedBootloader, SimOptions } from '../core/protocols/uart/simulator';
import { addr, formatSize, hex16 } from '../core/util/bytes';

const SIM_TARGETS: Record<string, Partial<SimOptions>> = {
  'STM32F103C8 (64 KB, legacy erase)': {},
  'STM32G071RB (128 KB, extended erase)': {
    pid: 0x460, flashKB: 128, pageSize: 2048, flashSizeReg: 0x1fff75e0, bootloaderVersion: 0xb3, extendedErase: true,
  },
  'STM32F103C8 (readout-protected)': { readoutProtected: true },
};

const INTERFACES: { id: InterfaceKind; label: string; api: () => boolean }[] = [
  { id: 'stlink', label: 'ST-LINK', api: isWebUsbSupported },
  { id: 'uart', label: 'UART', api: isWebSerialSupported },
  { id: 'dfu', label: 'USB DFU', api: isWebUsbSupported },
  { id: 'sim', label: 'Simulator', api: () => true },
];

export function ConnectionPanel({ f }: { f: Flasher }) {
  const [kind, setKind] = useState<InterfaceKind>('stlink');
  const [baud, setBaud] = useState(115200);
  const [autoBoot, setAutoBoot] = useState(false);
  const [invBoot0, setInvBoot0] = useState(false);
  const [invReset, setInvReset] = useState(false);
  const [simTarget, setSimTarget] = useState(Object.keys(SIM_TARGETS)[0]);
  const [swdKhz, setSwdKhz] = usePersistent('stlink.swdKhz', 0, (x) => (typeof x === 'number' ? x : null));
  const [underReset, setUnderReset] = usePersistent('stlink.underReset', false, (x) => (typeof x === 'boolean' ? x : null));
  const connected = !!f.target;
  const iface = INTERFACES.find((i) => i.id === kind)!;

  const doConnect = () =>
    f.connect(async () => {
      switch (kind) {
        case 'uart': {
          const port = await requestSerialPort();
          return new UartProgrammer('uart', () => SerialTransport.open(port, { baudRate: baud, parity: 'even' }), {
            enabled: autoBoot, invertBoot0: invBoot0, invertReset: invReset,
          });
        }
        case 'dfu':
          return new DfuProgrammer(await requestDfuDevice());
        case 'stlink':
          return new StlinkProgrammer(await requestStLink(), { swdKhz: swdKhz || undefined, underReset });
        case 'sim': {
          const sim = new SimulatedBootloader({ ...SIM_TARGETS[simTarget], latencyMs: 2 });
          return new UartProgrammer('sim', async () => sim.hostSide);
        }
      }
    });

  return (
    <aside className="side">
      <section className="card">
        <h3>Connection</h3>
        <div className="seg">
          {INTERFACES.map((i) => (
            <button
              key={i.id}
              className={kind === i.id ? 'on' : ''}
              disabled={connected || !!f.busy}
              onClick={() => setKind(i.id)}
              title={i.api() ? '' : 'Not supported by this browser'}
            >
              {i.label}
            </button>
          ))}
        </div>

        {kind === 'uart' && (
          <div className="form">
            <label>
              Baud rate
              <select value={baud} disabled={connected} onChange={(e) => setBaud(Number(e.target.value))}>
                {[9600, 19200, 38400, 57600, 115200, 230400, 460800].map((b) => (
                  <option key={b}>{b}</option>
                ))}
              </select>
            </label>
            <label>Parity <input value="Even (8E1)" disabled readOnly /></label>
            <label className="check">
              <input type="checkbox" checked={autoBoot} disabled={connected} onChange={(e) => setAutoBoot(e.target.checked)} />
              Auto-enter bootloader (RTS→BOOT0, DTR→NRST)
            </label>
            {autoBoot && (
              <>
                <label className="check sub">
                  <input type="checkbox" checked={invBoot0} disabled={connected} onChange={(e) => setInvBoot0(e.target.checked)} />
                  Invert BOOT0 (RTS)
                </label>
                <label className="check sub">
                  <input type="checkbox" checked={invReset} disabled={connected} onChange={(e) => setInvReset(e.target.checked)} />
                  Invert reset (DTR)
                </label>
              </>
            )}
            <p className="hint">Without auto-enter: set BOOT0=1, press reset, then Connect.</p>
          </div>
        )}
        {kind === 'dfu' && (
          <p className="hint">
            Put the chip in system bootloader (BOOT0=1 + reset) and plug USB. It shows up as “STM32 BOOTLOADER” (0483:df11).
          </p>
        )}
        {kind === 'stlink' && (
          <div className="form">
            <label>
              SWD clock
              <select value={swdKhz} disabled={connected} onChange={(e) => setSwdKhz(Number(e.target.value))}>
                <option value={0}>Probe default</option>
                {[24000, 8000, 4000, 1800, 950, 480, 240, 100, 25, 5].map((k) => (
                  <option key={k} value={k}>{k >= 1000 ? `${k / 1000} MHz` : `${k} kHz`}{k > 4000 ? ' (V3)' : ''}</option>
                ))}
              </select>
            </label>
            <label className="check" title="Hold NRST while attaching and stop at the reset vector, before the firmware runs. Use it when the chip sleeps, reuses the SWD pins or crashes at start.">
              <input type="checkbox" checked={underReset} disabled={connected} onChange={(e) => setUnderReset(e.target.checked)} />
              Connect under reset (needs NRST)
            </label>
            <p className="hint">Connect SWDIO, SWCLK, GND (and NRST). Works with ST-LINK/V2, V2-1 (Nucleo/Discovery) and V3. Lower the clock for long wires.</p>
          </div>
        )}
        {kind === 'sim' && (
          <div className="form">
            <label>
              Virtual target
              <select value={simTarget} disabled={connected} onChange={(e) => setSimTarget(e.target.value)}>
                {Object.keys(SIM_TARGETS).map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
            </label>
            <p className="hint">A byte-accurate model of the UART bootloader. Try every feature without hardware.</p>
          </div>
        )}

        {!iface.api() && <p className="warn">This browser does not support {iface.label}. Use Chrome or Edge.</p>}

        {connected ? (
          <button className="primary danger" onClick={f.disconnect}>Disconnect</button>
        ) : (
          <button className="primary" onClick={doConnect} disabled={!!f.busy || !iface.api()}>
            {f.busy === 'Connecting' ? 'Connecting…' : 'Connect'}
          </button>
        )}
      </section>

      <section className="card">
        <h3>
          Target <span className={'dot ' + (connected ? 'ok' : '')} />
        </h3>
        {f.target ? (
          <dl className="info">
            <dt>Device</dt>
            <dd>{f.target.name}</dd>
            {f.target.pid !== undefined && (
              <>
                <dt>Product ID</dt>
                <dd>0x{hex16(f.target.pid)}</dd>
              </>
            )}
            {f.target.family && (
              <>
                <dt>Family</dt>
                <dd>STM32{f.target.family}</dd>
              </>
            )}
            <dt>Flash</dt>
            <dd>
              {formatSize(f.target.flash.size)} @ {addr(f.target.flash.base)}
            </dd>
            <dt>Sectors</dt>
            <dd>{f.target.flash.sectors.length}</dd>
            {f.target.details.map(([k, v]) => (
              <span key={k} className="contents">
                <dt>{k}</dt>
                <dd>{v}</dd>
              </span>
            ))}
          </dl>
        ) : (
          <p className="muted">Not connected</p>
        )}
      </section>
    </aside>
  );
}
