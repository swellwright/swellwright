import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';

/** Filesystems that forget at a power cut: `tmpfs` and `ramfs` (the magic numbers `statfs` reports on Linux). */
const VOLATILE_FILESYSTEMS: ReadonlySet<number> = new Set([0x01021994, 0x858458f6]);

/** Flushes a directory so that a file created, renamed or removed in it survives a power cut. */
export async function fsyncDirectory(path: string): Promise<void> {
  // Windows cannot open a directory for flushing; the supported runtime is Linux, where a failure here is a failure.
  if (process.platform === 'win32') return;
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Writes a whole file so that a reader sees the old content or the new one and never half of it: a file of its own name,
 * flushed, renamed over the target, and the directory flushed.
 */
export async function writeFileAtomically(
  directory: string,
  name: string,
  text: string,
): Promise<void> {
  const temporary = join(directory, `.${name}.${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx', 0o640);
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await rename(temporary, join(directory, name));
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await fsyncDirectory(directory);
}

/** Creates a file that must not exist yet, flushes it and its directory; an existing file is an `EEXIST` error, never replaced. */
export async function createFileDurably(
  directory: string,
  name: string,
  text: string,
): Promise<void> {
  const handle = await open(join(directory, name), 'wx', 0o640);
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fsyncDirectory(directory);
}

/** Appends one line to an existing file and flushes it. A file that is not there is an error: nothing is created here. */
export async function appendLineDurably(
  directory: string,
  name: string,
  line: string,
): Promise<void> {
  // `a` without `x` or `O_CREAT` semantics of ours: opening for append creates a missing file, so refuse that first.
  const handle = await open(join(directory, name), constants.O_WRONLY | constants.O_APPEND);
  try {
    await handle.appendFile(`${line}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Why a control directory cannot be trusted to keep what is written to it, or `undefined` when it can. */
export async function durabilityOfDirectory(directory: string): Promise<'not_durable' | undefined> {
  try {
    const stats = await statfs(directory);
    if (VOLATILE_FILESYSTEMS.has(stats.type)) return 'not_durable';
    const probe = join(directory, `.probe.${randomUUID()}`);
    const handle = await open(probe, 'wx', 0o600);
    try {
      await handle.writeFile('x');
      await handle.sync();
    } finally {
      await handle.close();
      await unlink(probe).catch(() => undefined);
    }
    await fsyncDirectory(directory);
    return undefined;
  } catch {
    return 'not_durable';
  }
}

/** True when this process can create a file in the directory (it must not be able to in the operator's). */
export async function isWritableDirectory(directory: string): Promise<boolean> {
  const probe = join(directory, `.write-probe.${randomUUID()}`);
  try {
    const handle = await open(probe, 'wx', 0o600);
    await handle.close();
    await unlink(probe).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}
