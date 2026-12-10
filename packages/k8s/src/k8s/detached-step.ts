import * as fs from 'fs'
import * as path from 'path'
import * as stream from 'stream'
import { v1 as uuidv4 } from 'uuid'
import * as shlex from 'shlex'
// Type-only, so it doesn't load utils (and through it the kube client) at
// runtime
import type { SharedVolumePath } from './utils'

// Kept free of the kube client so it can be tested without a cluster.

// Written by the hook into `rc` and `pid` before launch, and overwritten in
// place by the scripts.
const PENDING = 'pending'

/*
 * The script connection from the runner to the container is now short-lived.
 * Previously, the connection was a websocket that if disconnected, would cut
 * the step short falsely marking it successful.
 *
 * The writeDetachedStepScript wraps the passed user commands with a
 * script that handles, storing the exit code and output. The scripts and output
 * are written to a shared working directory that both the runner and container
 * access.
 *
 * 1. The runner uses the kubelet API to execute launch.sh
 * 2. launch.sh starts body.sh in the backgound and returns right away.
 * 3. body.sh run the user-defined command.
 *   - Output goes to a file (_step/<uuid>/out) on the shared work volume.
 *   - Return code is saved to a file (`rc`) on the shared work volume.
 * 4. The runner reads the output and return code from the shared work volume.
 *
 * The hook creates `out`, `rc` and `pid` before launch, and the scripts only
 * overwrite them. A step can fill the work volume, and overwriting existing
 * bytes needs no new space, so the exit code still gets recorded.
 */
export function writeDetachedStepScripts(
  command: string[],
  containerTempDir = '/__w/_temp'
): SharedVolumePath {
  const id = uuidv4()
  const runnerPath = path.join(process.env.RUNNER_TEMP as string, '_step', id)
  const containerPath = `${containerTempDir}/_step/${id}`
  fs.mkdirSync(runnerPath, { recursive: true })
  // The job container can run as a different user than the runner
  fs.chmodSync(runnerPath, 0o777)
  for (const [name, content] of [
    ['out', ''],
    ['rc', `${PENDING}\n`],
    ['pid', `${PENDING}\n`]
  ]) {
    const filePath = path.join(runnerPath, name)
    fs.writeFileSync(filePath, content)
    fs.chmodSync(filePath, 0o666)
  }

  // Escape quotes to ensure it can be safely passed to shell
  const dir = `d=${shlex.quote(containerPath)}`
  // stdout and stderr share one file this ensures the output retains its
  // order; the runner handles both streams the same way. If body.sh is sent
  // TERM (kill.sh on cancel), it passes the signal to the command instead of
  // dying, then waits for the command to actually exit so it can still write
  // `rc` (a file containing the return code). A caught signal makes `wait` return early, hence the loop. umask
  // keeps the files readable by the runner whatever user the container runs
  // as.
  //
  // The trap is set first so a TERM that arrives while body.sh is still
  // starting (a cancel right after launch) isn't lost: it's remembered and
  // sent to the command as soon as the command exists.
  //
  // body.sh holds the `alive` FIFO open for as long as it runs (see
  // AliveFifo). The command gets 9>&- so its processes don't hold it too and
  // hide body.sh dying. `1<>` opens `rc` without truncating it, so the code
  // is written over the placeholder; readDetachedStepExitCode only reads the
  // first line, so leftover placeholder bytes don't matter.
  fs.writeFileSync(
    path.join(runnerPath, 'body.sh'),
    `#!/bin/sh
child=
term=
trap 'term=1; [ -n "$child" ] && kill -s TERM "$child" 2>/dev/null' TERM
${dir}
umask 022
if mkfifo "$d/alive.tmp" 2>/dev/null; then
  exec 9<>"$d/alive.tmp" && mv "$d/alive.tmp" "$d/alive"
fi
${shlex.join(command)} >"$d/out" 2>&1 </dev/null 9>&- &
child=$!
[ -n "$term" ] && kill -s TERM "$child" 2>/dev/null
wait "$child"
rc=$?
while kill -0 "$child" 2>/dev/null; do
  wait "$child"
  rc=$?
done
echo "$rc" 1<>"$d/rc"
`
  )
  // mkdir is atomic, so only the first launch.sh to run starts the step. A
  // retried launch (after the exec connection dropped and the outcome is
  // unknown) is then safe. mkdir can also fail for lack of space, so launch.sh
  // only treats the step as started when the directory exists; otherwise it
  // fails and the hook retries, then fails the step. setsid makes the step
  // its own process group so kill.sh can signal the whole tree. It's
  // optional; without it only body.sh gets the signal.
  fs.writeFileSync(
    path.join(runnerPath, 'launch.sh'),
    `#!/bin/sh
${dir}
mkdir "$d/launched" 2>/dev/null || { [ -d "$d/launched" ] && exit 0; exit 1; }
trap '' HUP
if command -v setsid >/dev/null 2>&1; then
  setsid sh "$d/body.sh" </dev/null >/dev/null 2>&1 &
else
  sh "$d/body.sh" </dev/null >/dev/null 2>&1 &
fi
echo $! 1<>"$d/pid"
`
  )
  // dash needs -- before a negative (process group) pid and busybox rejects
  // it, so kill.sh tries both before falling back to body.sh alone.
  fs.writeFileSync(
    path.join(runnerPath, 'kill.sh'),
    `#!/bin/sh
${dir}
read -r pid <"$d/pid" || exit 1
case $pid in ''|*[!0-9]*) exit 1 ;; esac
kill -s TERM -- "-$pid" 2>/dev/null ||
  kill -s TERM "-$pid" 2>/dev/null ||
  kill -s TERM "$pid"
`
  )
  return { runnerPath, containerPath }
}

// Reads the exit code from the step directory (its runner-side path).
// Returns undefined until the step has written its exit code. Only the first
// line counts, since the code is written over a longer placeholder. A first
// line that isn't all digits is treated as not written yet: it can only come
// from reading while the overwrite is in progress. Errors other than the file
// not existing are thrown, so an unreadable file fails the step instead of
// waiting on it forever.
export function readDetachedStepExitCode(
  stepRunnerPath: string
): number | undefined {
  let content: string
  try {
    content = fs.readFileSync(path.join(stepRunnerPath, 'rc'), 'utf8')
  } catch (err) {
    if (isNotFound(err)) {
      return undefined
    }
    throw err
  }
  const firstLine = content.split('\n', 1)[0].trim()
  if (!/^\d+$/.test(firstLine)) {
    return undefined
  }
  return parseInt(firstLine, 10)
}

// Tells whether body.sh has exited, however it exited (including kill -9,
// which leaves no exit code). body.sh holds the write end of the `alive` FIFO
// and the kernel closes it when the process dies, so a read on the runner
// side returns end-of-file once body.sh is gone.
//
// That only holds when both containers share a kernel. On another node the
// runner would open its own, separate pipe with no writer and always see
// end-of-file. So a closed FIFO only counts once a read has seen the writer
// (EAGAIN: no data, writer present). Until then, including when the
// container has no mkfifo, this reports false and the hook falls back to the
// pod checks.
export class AliveFifo {
  private armed = false

  constructor(private readonly fifoPath: string) {}

  isClosed(): boolean {
    let fd: number
    try {
      fd = fs.openSync(
        this.fifoPath,
        fs.constants.O_RDONLY | fs.constants.O_NONBLOCK
      )
    } catch (err) {
      if (isNotFound(err)) {
        return false // body.sh hasn't created it (yet)
      }
      throw err
    }
    try {
      const eof = fs.readSync(fd, Buffer.alloc(1), 0, 1, null) === 0
      return eof && this.armed
    } catch (err) {
      if ((err as { code?: unknown })?.code === 'EAGAIN') {
        this.armed = true
        return false
      }
      throw err
    } finally {
      fs.closeSync(fd)
    }
  }
}

// Copies whatever has been appended to a file since the last pump.
export class FileTail {
  private fd: number | undefined
  private position = 0
  private readonly buffer = Buffer.alloc(64 * 1024)

  constructor(
    private readonly filePath: string,
    private readonly out: stream.Writable
  ) {}

  pump(): void {
    if (this.fd === undefined) {
      try {
        this.fd = fs.openSync(this.filePath, 'r')
      } catch (err) {
        if (isNotFound(err)) {
          return // the step hasn't created it yet
        }
        throw err
      }
    }
    while (true) {
      const bytesRead = fs.readSync(
        this.fd,
        this.buffer,
        0,
        this.buffer.length,
        this.position
      )
      if (bytesRead === 0) {
        return
      }
      this.position += bytesRead
      this.out.write(Buffer.from(this.buffer.subarray(0, bytesRead)))
    }
  }

  // Reads the rest of the file through a fresh descriptor. On a network
  // volume (NFS) a descriptor held open while another node writes can keep
  // seeing a stale size; opening the file again revalidates it.
  finish(): void {
    this.close()
    this.pump()
    this.close()
  }

  close(): void {
    if (this.fd !== undefined) {
      fs.closeSync(this.fd)
      this.fd = undefined
    }
  }
}

function isNotFound(err: unknown): boolean {
  return (err as { code?: unknown })?.code === 'ENOENT'
}
