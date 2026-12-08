import { addr, formatSize } from '../util/bytes';
import { FlasherError, throwIfAborted } from '../util/errors';
import { Logger } from '../util/log';
import { ProgressFn } from '../util/progress';
import { MemoryImage, Segment } from '../formats/image';
import { assertImageInFlash, planErase, Sector } from '../targets/geometry';
import { Programmer, TargetInfo } from './types';

export type EraseMode = 'sectors' | 'mass' | 'none';

export interface ProgramOptions {
  erase: EraseMode;
  verify: boolean;
  run: boolean;
}

/** Pad every segment out to `unit` alignment with 0xFF, merging segments that then touch. */
export function alignImage(image: MemoryImage, unit: number): MemoryImage {
  if (unit <= 1) return image;
  const segs: Segment[] = [];
  for (const s of image.segments) {
    const start = Math.floor(s.address / unit) * unit;
    const end = Math.ceil((s.address + s.data.length) / unit) * unit;
    const prev = segs[segs.length - 1];
    if (prev && prev.address + prev.data.length >= start) {
      const newEnd = Math.max(end, prev.address + prev.data.length);
      prev.data = image.slice(prev.address, newEnd - prev.address);
    } else {
      segs.push({ address: start, data: image.slice(start, end - start) });
    }
  }
  return new MemoryImage(segs, image.entry);
}

export interface Ctx {
  p: Programmer;
  target: TargetInfo;
  log: Logger;
  progress?: ProgressFn;
  signal?: AbortSignal;
}

export async function readMemory(ctx: Ctx, a: number, len: number): Promise<Uint8Array> {
  ctx.log.info(`Reading ${formatSize(len)} from ${addr(a)}`);
  const data = await ctx.p.read(a, len, (d) => ctx.progress?.({ phase: 'Reading', done: d, total: len }), ctx.signal);
  ctx.log.success(`Read ${formatSize(len)} from ${addr(a)}`);
  return data;
}

export async function eraseSectors(ctx: Ctx, sectors: Sector[]): Promise<void> {
  if (!sectors.length) return;
  ctx.log.info(`Erasing ${sectors.length} sector(s): ${sectors[0].index}..${sectors[sectors.length - 1].index}`);
  ctx.progress?.({ phase: 'Erasing', done: 0, total: sectors.length });
  await ctx.p.eraseSectors(sectors, (d) => ctx.progress?.({ phase: 'Erasing', done: d, total: sectors.length }), ctx.signal);
  ctx.log.success('Sector erase done');
}

export async function massErase(ctx: Ctx): Promise<void> {
  ctx.log.info('Full chip erase… (may take up to a minute)');
  ctx.progress?.({ phase: 'Erasing (full chip)', done: 0, total: 1 });
  await ctx.p.massErase();
  ctx.progress?.({ phase: 'Erasing (full chip)', done: 1, total: 1 });
  ctx.log.success('Full chip erase done');
}

/** Compare flash with the image; returns the first mismatch address or null. */
export async function verify(ctx: Ctx, image: MemoryImage): Promise<number | null> {
  const total = image.byteCount;
  let base = 0;
  for (const s of image.segments) {
    throwIfAborted(ctx.signal);
    const got = await ctx.p.read(
      s.address,
      s.data.length,
      (d) => ctx.progress?.({ phase: 'Verifying', done: base + d, total }),
      ctx.signal,
    );
    for (let i = 0; i < s.data.length; i++) {
      if (got[i] !== s.data[i]) return s.address + i;
    }
    base += s.data.length;
  }
  return null;
}

/** Full programming flow: validate → erase → write → verify → run. */
export async function program(ctx: Ctx, input: MemoryImage, opts: ProgramOptions): Promise<void> {
  if (input.isEmpty) throw new FlasherError('The file contains no data');
  const { log } = ctx;
  const image = alignImage(input, ctx.p.writeUnit);
  assertImageInFlash(ctx.target.flash, image);
  const t0 = performance.now();

  if (opts.erase === 'mass') await massErase(ctx);
  else if (opts.erase === 'sectors') await eraseSectors(ctx, planErase(ctx.target.flash, image));
  throwIfAborted(ctx.signal);

  const total = image.byteCount;
  log.info(`Programming ${formatSize(total)} in ${image.segments.length} segment(s)`);
  let base = 0;
  for (const s of image.segments) {
    log.debug(`  segment ${addr(s.address)} – ${addr(s.address + s.data.length - 1)}`);
    await ctx.p.write(s.address, s.data, (d) => ctx.progress?.({ phase: 'Programming', done: base + d, total }), ctx.signal);
    base += s.data.length;
  }
  const secs = (performance.now() - t0) / 1000;
  log.success(`Programmed ${formatSize(total)} in ${secs.toFixed(1)} s (${formatSize(Math.round(total / secs))}/s)`);

  if (opts.verify) {
    log.info('Verifying…');
    const bad = await verify(ctx, image);
    if (bad !== null) throw new FlasherError(`Verify FAILED at ${addr(bad)}`);
    log.success('Verify OK');
  }
  if (opts.run) {
    const start = ctx.target.flash.base;
    log.info(`Starting application at ${addr(start)}`);
    await ctx.p.run(start);
  }
}
