import * as fs from 'fs'
import * as path from 'path'
import * as stream from 'stream'
import { v1 as uuidv4 } from 'uuid'
import * as shlex from 'shlex'
// Type-only, so it doesn't load utils (and through it the kube client) at
// runtime
import type { SharedVolumePath } from './utils'

// Kept free of the kube client so it can be tested without a cluster.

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

  // Escape quotes to ensure it can be safely passed to shell
  const dir = `d=${shlex.quote(containerPath)}`
  // stdout and stderr share one file this ensures the output retains its
  // order; the runner handles both streams the same way. If body.sh is sent
  // TERM (kill.sh on cancel), it passes the signal to the command instead of
  // dying, then waits for the command to actually exit so it can still write
  // `rc` (a file containing the return code). A caught signal makes `wait` return early, hence the loop. umask
  // keeps the files readable by the runner whatever user the container runs
  // as.
  fs.writeFileSync(
    path.join(runnerPath, 'body.sh'),
    `#!/bin/sh
${dir}
umask 022
${shlex.join(command)} >"$d/out" 2>&1 </dev/null &
child=$!
trap 'kill -s TERM "$child" 2>/dev/null' TERM
wait "$child"
rc=$?
while kill -0 "$child" 2>/dev/null; do
  wait "$child"
  rc=$?
done
echo "$rc" >"$d/rc.tmp" && mv "$d/rc.tmp" "$d/rc"
`
  )
  // mkdir is atomic, so only the first launch.sh to run starts the step. A
  // retried launch (after the exec connection dropped and the outcome is
  // unknown) is then safe. setsid makes the step its own process group so
  // kill.sh can signal the whole tree. It's optional; without it only body.sh
  // gets the signal.
  fs.writeFileSync(
    path.join(runnerPath, 'launch.sh'),
    `#!/bin/sh
${dir}
mkdir "$d/launched" 2>/dev/null || exit 0
trap '' HUP
if command -v setsid >/dev/null 2>&1; then
  setsid sh "$d/body.sh" </dev/null >/dev/null 2>&1 &
else
  sh "$d/body.sh" </dev/null >/dev/null 2>&1 &
fi
echo $! >"$d/pid.tmp" && mv "$d/pid.tmp" "$d/pid"
`
  )
  fs.writeFileSync(
    path.join(runnerPath, 'kill.sh'),
    `#!/bin/sh
${dir}
pid=$(cat "$d/pid") || exit 1
kill -s TERM -- "-$pid" 2>/dev/null || kill -s TERM "$pid"
`
  )
  return { runnerPath, containerPath }
}

// Reads the exit code from the step directory (its runner-side path).
// Returns undefined until the step has written its exit code. Errors other
// than the file not existing yet are thrown, so an unreadable file fails the
// step instead of waiting on it forever.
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
  const exitCode = parseInt(content.trim(), 10)
  if (Number.isNaN(exitCode)) {
    throw new Error(`the step wrote an invalid exit code: ${content}`)
  }
  return exitCode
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
