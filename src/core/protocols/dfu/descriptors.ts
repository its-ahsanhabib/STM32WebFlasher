export interface InterfaceDesc {
  number: number;
  alternate: number;
  cls: number;
  subclass: number;
  protocol: number;
  iInterface: number;
}
export interface DfuFunctional {
  attributes: number;
  detachTimeout: number;
  transferSize: number;
  dfuVersion: number;
}

/** Walk a raw configuration descriptor, collecting interface and DFU functional descriptors. */
export function parseConfigDescriptor(b: Uint8Array): { interfaces: InterfaceDesc[]; functional: DfuFunctional | null } {
  const interfaces: InterfaceDesc[] = [];
  let functional: DfuFunctional | null = null;
  let o = 0;
  while (o + 2 <= b.length) {
    const len = b[o];
    const type = b[o + 1];
    if (len < 2) break;
    if (type === 0x04 && len >= 9) {
      interfaces.push({
        number: b[o + 2], alternate: b[o + 3], cls: b[o + 5], subclass: b[o + 6], protocol: b[o + 7], iInterface: b[o + 8],
      });
    } else if (type === 0x21 && len >= 7) {
      functional = {
        attributes: b[o + 2],
        detachTimeout: b[o + 3] | (b[o + 4] << 8),
        transferSize: b[o + 5] | (b[o + 6] << 8),
        dfuVersion: len >= 9 ? b[o + 7] | (b[o + 8] << 8) : 0x0100,
      };
    }
    o += len;
  }
  return { interfaces, functional };
}

export function decodeStringDescriptor(b: Uint8Array): string {
  const len = Math.min(b[0] ?? 0, b.length);
  let s = '';
  for (let i = 2; i + 1 < len; i += 2) s += String.fromCharCode(b[i] | (b[i + 1] << 8));
  return s;
}
