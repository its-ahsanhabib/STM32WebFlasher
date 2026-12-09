# SWO / ITM trace core

The decoders in this folder are copied from
[DD-SWOV](https://github.com/its-ahsanhabib/DD-SWOV) (STM32 SWO Viewer, MIT), commit `84abcf1`.
They are pure TypeScript with no Node or DOM APIs, so they run unchanged in the browser.

| File | From DD-SWOV | Local changes |
|---|---|---|
| `itmDecoder.ts` | `src/core/itmDecoder.ts` | `stimulusPages` option (off in the flasher: Cortex-M3/M4/M7 have ports 0..31 only, and dropped bytes that look like a page packet invented ports such as 16446); `markGap()` drops a half-read packet after the probe lost bytes. Worth porting back. |
| `itmEncoder.ts` | `src/core/itmEncoder.ts` | none (used by tests and the simulated stream) |
| `tpiuDeformatter.ts` | `src/core/tpiuDeformatter.ts` | none |
| `elfParser.ts` | `src/core/elfParser.ts` | none (used by the Serial tab's fault decoder) |
| `exceptions.ts` | `src/core/exceptions.ts` | none |
| `profiler.ts` | `src/core/profiler.ts` | none (not wired into the UI yet) |
| `isrMarkers.ts` | `src/core/isrMarkers.ts` | none (not wired into the UI yet) |
| `ansi.ts` | `src/ui/lib/ansi.ts` | `stripAnsi()` added for filtering and export |
| `commandGen.ts` | `src/core/commandGen.ts` | `GenOutput.regs` exposes the register writes behind `mww` |

Tests copied from `src/core/__tests__/` live in `tests/swo/`. The engine-level ISR-marker test was
left out because it drives DD-SWOV's Node engine; `tests/swo/fixtures/` holds DD-SWOV's ELF builders.

Written for this project (not in DD-SWOV):

- `session.ts`: browser replacement for DD-SWOV's `engine.ts`. It turns raw SWO bytes into console lines and stats, with a type for each port (text, int, uint, hex, float32, hide).
- `source.ts`: the `SwoSource` interface that programmers offer, plus the STM32 family → command-generator mapping.
- `clock.ts`: works out HCLK from the RCC registers (F1/F3, F2/F4/F7, L4/G4) so the SWO prescaler matches the firmware.
- `sim-source.ts`: a simulated ITM stream for the Simulator connection.
- `../protocols/stlink/swo.ts`: sets up TPIU/ITM/DWT over SWD and polls the ST-LINK trace endpoint.

## Keeping in sync

Fixes to a copied decoder should go to DD-SWOV first, then be copied here by hand. Keep the
header line in each file and update the commit in this table. Run `npm test` afterwards: the
copied tests and `tests/swo/swo-capture.test.ts` must pass.
