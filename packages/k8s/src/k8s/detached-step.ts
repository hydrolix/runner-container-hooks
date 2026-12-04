import * as fs from 'fs'
import * as path from 'path'
import * as stream from 'stream'
import { v1 as uuidv4 } from 'uuid'
import * as shlex from 'shlex'

// Kept free of the kube client so it can be tested without a cluster.

export interface DetachedStepPaths {
  runnerDir: string
  containerDir: string
}

// Writes the scripts that run a step detached from the exec connection.
// launch.sh starts body.sh in the background and returns right away, so the
// exec that runs it is short-lived. body.sh runs the step with its output
// redirected to a file on the shared work volume, then writes the exit code to
// `rc`. The runner reads those files from its side of the volume, so an exec
// connection dropping (e.g. an EKS API server being replaced) can't cut the
// step short. kill.sh signals the step's process group on cancellation.
export function writeDetachedStepScripts(
  command: string[],
  containerTempDir = '/__w/_temp'
): DetachedStepPaths {
  const id = uuidv4()
  const runnerDir = path.join(process.env.RUNNER_TEMP as string, '_step', id)
  const containerDir = `${containerTempDir}/_step/${id}`
  fs.mkdirSync(runnerDir, { recursive: true })
  // The job container can run as a different user than the runner
  fs.chmodSync(runnerDir, 0o777)

  const dir = `d=${shlex.quote(containerDir)}`
  // stdout and stderr share one file so their order is kept; the runner
  // handles both streams the same way. body.sh outlives a TERM so it can still
  // record the exit code: it forwards the signal to the step and waits again
  // until the step has really exited. umask keeps the files readable by the
  // runner whatever user the container runs as.
  fs.writeFileSync(
    path.join(runnerDir, 'body.sh'),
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
    path.join(runnerDir, 'launch.sh'),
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
    path.join(runnerDir, 'kill.sh'),
    `#!/bin/sh
${dir}
pid=$(cat "$d/pid") || exit 1
kill -s TERM -- "-$pid" 2>/dev/null || kill -s TERM "$pid"
`
  )
  return { runnerDir, containerDir }
}

// Returns undefined until the step has written its exit code. Errors other
// than the file not existing yet are thrown, so an unreadable file fails the
// step instead of waiting on it forever.
export function readDetachedStepExitCode(
  runnerDir: string
): number | undefined {
  let content: string
  try {
    content = fs.readFileSync(path.join(runnerDir, 'rc'), 'utf8')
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
