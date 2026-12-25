import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

interface Section { off: number; len: number }

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0); // Signal 0 only checks that the process exists.
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// A save that was stopped halfway leaves its .tmp file behind. If one can't be
// deleted, the next save tries again.
async function removeLeftovers(path: string): Promise<void> {
  const prefix = `${basename(path)}.`;
  for (const file of await readdir(dirname(path))) {
    const pid = file.startsWith(prefix) ? /^(\d+)\.tmp$/.exec(file.slice(prefix.length))?.[1] : undefined;
    if (pid && !isRunning(Number(pid))) await rm(join(dirname(path), file), { force: true }).catch(() => {});
  }
}

// Windows refuses to replace a file while another program is reading it.
async function replace(from: string, to: string): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      return await rename(from, to);
    } catch (err) {
      if (tries === 5) throw err;
      await setTimeout(200);
    }
  }
}

// File layout: magic, header length, JSON header, then the raw arrays.
export async function writeCache(
  path: string, magic: string, info: object, arrays: [string, ArrayBufferView][],
): Promise<number> {
  const sections: Record<string, Section> = {};
  let size = 0;
  for (const [name, a] of arrays) {
    sections[name] = { off: size, len: a.byteLength };
    size += a.byteLength;
  }

  const header = Buffer.from(JSON.stringify({ ...info, sections }), 'utf8');
  const prefix = Buffer.alloc(magic.length + 4);
  prefix.write(magic, 0, 'ascii');
  prefix.writeUInt32LE(header.length, magic.length);

  // Rename at the end so a stopped save never leaves half a file.
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await removeLeftovers(path);
    await writeFile(tmp, [prefix, header, ...arrays.map(([, a]) => Buffer.from(a.buffer, a.byteOffset, a.byteLength))]);
    await replace(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return prefix.length + header.length + size;
}

// The saved file only makes the next run faster, so carry on without it.
export async function trySave(what: string, path: string, log: boolean, save: () => Promise<number>): Promise<void> {
  try {
    const bytes = await save();
    if (log) process.stderr.write(`  cached ${what} -> ${path} (${(bytes / 1e6).toFixed(0)} MB)\n`);
  } catch (err) {
    process.stderr.write(`  could not save ${path}: ${(err as Error).message}\n`);
  }
}

export interface Cache<Info> {
  info: Info;
  read<T>(name: string, ctor: new (b: ArrayBuffer) => T): T;
}

export async function readCache<Info>(path: string, magic: string): Promise<Cache<Info>> {
  const buf = await readFile(path);
  if (buf.toString('ascii', 0, magic.length) !== magic) {
    throw new Error(`${path} was written by another version`);
  }

  const start = magic.length + 4;
  const base = start + buf.readUInt32LE(magic.length);
  const { sections, ...info } = JSON.parse(buf.toString('utf8', start, base));

  let size = 0;
  for (const s of Object.values(sections as Record<string, Section>)) size += s.len;
  if (buf.length !== base + size) throw new Error(`${path} is incomplete`);

  return {
    info: info as Info,
    // Copy the bytes to avoid alignment errors.
    read(name, ctor) {
      const from = buf.byteOffset + base + sections[name].off;
      return new ctor(buf.buffer.slice(from, from + sections[name].len) as ArrayBuffer);
    },
  };
}
