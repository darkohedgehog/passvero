import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { open } from "node:fs/promises";

// flock(2) is associated with the open file description shared with child FD 3.
// The parent keeps its descriptor open after util-linux flock exits. Closing it
// (including process death or reboot) releases the lock. Never unlink the inode.
export async function acquireProducerLock(path: string): Promise<null | (() => Promise<void>)> {
  const handle = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1 || (st.mode & 0o777) !== 0o600) {
      throw new Error("PRIVATE_INPUT_REQUIRED");
    }
    const child = spawn("/usr/bin/flock", ["--exclusive", "--nonblock", "--conflict-exit-code", "75", "3"],
      { stdio: ["ignore", "ignore", "ignore", handle.fd] });
    const [code] = await once(child, "close");
    if (code === 75) { await handle.close(); return null; }
    if (code !== 0) throw new Error("LOCK_REQUIRED");
    return () => handle.close();
  } catch (error) {
    await handle.close();
    throw error;
  }
}
