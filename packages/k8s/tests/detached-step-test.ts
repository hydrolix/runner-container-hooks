import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as stream from 'stream'
import { spawnSync } from 'child_process'
import {
  AliveFifo,
  FileTail,
  readDetachedStepExitCode,
  writeDetachedStepScripts
} from '../src/k8s/detached-step'

async function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// Permission checks don't apply to root, so the read-only tests can't run as
// root.
const itUnlessRoot = process.getuid?.() === 0 ? it.skip : it

const hasSetsid =
  spawnSync('sh', ['-c', 'command -v setsid >/dev/null']).status === 0

// Runs the detached step scripts with the local sh. Passing RUNNER_TEMP as the
// container temp dir makes the container paths and runner paths the same, so
// no cluster is needed.
describe('detached step', () => {
  let runnerTemp: string

  beforeEach(() => {
    runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'detached-step-'))
    process.env['RUNNER_TEMP'] = runnerTemp
  })

  afterEach(() => {
    fs.rmSync(runnerTemp, { recursive: true, force: true })
  })

  async function waitForExitCode(stepPath: string): Promise<number> {
    for (let i = 0; i < 100; i++) {
      const exitCode = readDetachedStepExitCode(stepPath)
      if (exitCode !== undefined) {
        return exitCode
      }
      await sleep(50)
    }
    throw new Error('the step never wrote an exit code')
  }

  async function waitFor(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 100; i++) {
      if (condition()) {
        return
      }
      await sleep(50)
    }
    throw new Error('timed out')
  }

  function readPid(stepPath: string): number {
    const firstLine = fs
      .readFileSync(path.join(stepPath, 'pid'), 'utf8')
      .split('\n', 1)[0]
    return /^\d+$/.test(firstLine) ? parseInt(firstLine, 10) : NaN
  }

  function collect(): { out: stream.Writable; text: () => string } {
    const chunks: Buffer[] = []
    const out = new stream.Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk)
        callback()
      }
    })
    return { out, text: () => Buffer.concat(chunks).toString() }
  }

  it('returns before the step finishes and records its output and exit code', async () => {
    const script = path.join(runnerTemp, 'step.sh')
    fs.writeFileSync(
      script,
      'echo "line one"\necho "to stderr" >&2\nsleep 1\necho "line two"\nexit 3\n'
    )
    const { runnerPath: stepPath } = writeDetachedStepScripts(
      ['sh', '-e', script],
      runnerTemp
    )

    const started = Date.now()
    const launch = spawnSync('sh', [path.join(stepPath, 'launch.sh')])
    expect(launch.status).toBe(0)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(readPid(stepPath)).toBeGreaterThan(0)
    expect(readDetachedStepExitCode(stepPath)).toBeUndefined()

    const output = collect()
    const tail = new FileTail(path.join(stepPath, 'out'), output.out)
    await sleep(300)
    tail.pump()
    expect(output.text()).toBe('line one\nto stderr\n')

    expect(await waitForExitCode(stepPath)).toBe(3)
    tail.finish()
    expect(output.text()).toBe('line one\nto stderr\nline two\n')
  })

  it('stops the step with kill.sh', async () => {
    const script = path.join(runnerTemp, 'step.sh')
    fs.writeFileSync(script, 'sleep 30\n')
    const { runnerPath: stepPath } = writeDetachedStepScripts(
      ['sh', '-e', script],
      runnerTemp
    )
    spawnSync('sh', [path.join(stepPath, 'launch.sh')])

    // Like the hook, re-send until the step exits: a TERM sent right after
    // launch can reach the command before it starts and be lost.
    let exitCode: number | undefined
    for (let i = 0; i < 20 && exitCode === undefined; i++) {
      const kill = spawnSync('sh', [path.join(stepPath, 'kill.sh')])
      expect(kill.status).toBe(0)
      await sleep(250)
      exitCode = readDetachedStepExitCode(stepPath)
    }
    // 128 + SIGTERM
    expect(exitCode).toBe(143)
  })

  it('starts the step only once when launched again', async () => {
    const script = path.join(runnerTemp, 'step.sh')
    fs.writeFileSync(script, 'echo ran >>"$0.count"\n')
    const { runnerPath: stepPath } = writeDetachedStepScripts(
      ['sh', '-e', script],
      runnerTemp
    )
    expect(spawnSync('sh', [path.join(stepPath, 'launch.sh')]).status).toBe(0)
    expect(spawnSync('sh', [path.join(stepPath, 'launch.sh')]).status).toBe(0)
    expect(await waitForExitCode(stepPath)).toBe(0)
    await sleep(200)
    expect(fs.readFileSync(`${script}.count`, 'utf8')).toBe('ran\n')
  })

  it('throws when the exit code file cannot be read', () => {
    const stepPath = path.join(runnerTemp, 'unreadable')
    fs.mkdirSync(path.join(stepPath, 'rc'), { recursive: true })
    expect(() => readDetachedStepExitCode(stepPath)).toThrow()
  })

  it('reads only a whole exit code from the first line of rc', () => {
    const stepPath = path.join(runnerTemp, 'rc-test')
    fs.mkdirSync(stepPath)
    const rc = path.join(stepPath, 'rc')
    fs.writeFileSync(rc, 'pending\n')
    expect(readDetachedStepExitCode(stepPath)).toBeUndefined()
    // what echo 0 1<> leaves over the placeholder
    fs.writeFileSync(rc, '0\nnding\n')
    expect(readDetachedStepExitCode(stepPath)).toBe(0)
    fs.writeFileSync(rc, '143\nng\n')
    expect(readDetachedStepExitCode(stepPath)).toBe(143)
    // read while the overwrite was in progress
    fs.writeFileSync(rc, '1ending\n')
    expect(readDetachedStepExitCode(stepPath)).toBeUndefined()
  })

  itUnlessRoot(
    'records the exit code when no new files can be created',
    async () => {
      // A read-only directory stands in for a full volume: existing files can
      // be written, new ones can't be created.
      const script = path.join(runnerTemp, 'step.sh')
      fs.writeFileSync(script, 'echo "before"\nsleep 0.5\nexit 4\n')
      const { runnerPath: stepPath } = writeDetachedStepScripts(
        ['sh', '-e', script],
        runnerTemp
      )
      spawnSync('sh', [path.join(stepPath, 'launch.sh')])
      await sleep(200)
      fs.chmodSync(stepPath, 0o555)
      try {
        expect(await waitForExitCode(stepPath)).toBe(4)
        expect(fs.readFileSync(path.join(stepPath, 'out'), 'utf8')).toBe(
          'before\n'
        )
      } finally {
        fs.chmodSync(stepPath, 0o777)
      }
    }
  )

  itUnlessRoot('fails the launch when it cannot take the lock', () => {
    const { runnerPath: stepPath } = writeDetachedStepScripts(
      ['sh', '-c', 'exit 0'],
      runnerTemp
    )
    fs.chmodSync(stepPath, 0o555)
    try {
      const launch = spawnSync('sh', [path.join(stepPath, 'launch.sh')])
      expect(launch.status).not.toBe(0)
      expect(readPid(stepPath)).toBeNaN()
    } finally {
      fs.chmodSync(stepPath, 0o777)
    }
  })

  it('detects body.sh being killed without recording an exit code', async () => {
    const script = path.join(runnerTemp, 'step.sh')
    fs.writeFileSync(script, 'sleep 30\n')
    const { runnerPath: stepPath } = writeDetachedStepScripts(
      ['sh', '-e', script],
      runnerTemp
    )
    spawnSync('sh', [path.join(stepPath, 'launch.sh')])
    const alive = new AliveFifo(path.join(stepPath, 'alive'))
    await waitFor(() => fs.existsSync(path.join(stepPath, 'alive')))
    expect(alive.isClosed()).toBe(false)

    process.kill(readPid(stepPath), 'SIGKILL')
    await waitFor(() => alive.isClosed())
    expect(readDetachedStepExitCode(stepPath)).toBeUndefined()

    // The command outlives body.sh. With setsid, kill.sh still reaches it
    // through its process group. Without it (e.g. macOS) nothing can, so the
    // test cleans up itself.
    const kill = spawnSync('sh', [path.join(stepPath, 'kill.sh')])
    if (hasSetsid) {
      expect(kill.status).toBe(0)
    } else {
      spawnSync('pkill', ['-f', script])
    }
  })

  it('does not report a FIFO closed before seeing its writer', () => {
    // How a FIFO looks from another node: there is never a writer.
    const fifo = path.join(runnerTemp, 'alive')
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0)
    expect(new AliveFifo(fifo).isClosed()).toBe(false)
  })

  it('quotes command arguments', async () => {
    const { runnerPath: stepPath } = writeDetachedStepScripts(
      ['sh', '-c', 'echo "$0"', "it's $HOME"],
      runnerTemp
    )
    spawnSync('sh', [path.join(stepPath, 'launch.sh')])
    expect(await waitForExitCode(stepPath)).toBe(0)
    expect(fs.readFileSync(path.join(stepPath, 'out'), 'utf8')).toBe(
      "it's $HOME\n"
    )
  })
})
