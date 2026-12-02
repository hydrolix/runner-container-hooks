import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as stream from 'stream'
import { spawnSync } from 'child_process'
import { FileTail, readDetachedStepExitCode } from '../src/k8s'
import { sleep, writeDetachedStepScripts } from '../src/k8s/utils'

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

  async function waitForExitCode(runnerDir: string): Promise<number> {
    for (let i = 0; i < 100; i++) {
      const exitCode = readDetachedStepExitCode(runnerDir)
      if (exitCode !== undefined) {
        return exitCode
      }
      await sleep(50)
    }
    throw new Error('the step never wrote an exit code')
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
    const { runnerDir } = writeDetachedStepScripts(
      ['sh', '-e', script],
      runnerTemp
    )

    const started = Date.now()
    const launch = spawnSync('sh', [path.join(runnerDir, 'launch.sh')])
    expect(launch.status).toBe(0)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(fs.existsSync(path.join(runnerDir, 'pid'))).toBe(true)
    expect(readDetachedStepExitCode(runnerDir)).toBeUndefined()

    const stdout = collect()
    const stderr = collect()
    const outTail = new FileTail(path.join(runnerDir, 'out'), stdout.out)
    const errTail = new FileTail(path.join(runnerDir, 'err'), stderr.out)
    await sleep(300)
    outTail.pump()
    expect(stdout.text()).toBe('line one\n')

    expect(await waitForExitCode(runnerDir)).toBe(3)
    outTail.pump()
    errTail.pump()
    outTail.close()
    errTail.close()
    expect(stdout.text()).toBe('line one\nline two\n')
    expect(stderr.text()).toBe('to stderr\n')
  })

  it('stops the step with kill.sh', async () => {
    const script = path.join(runnerTemp, 'step.sh')
    fs.writeFileSync(script, 'sleep 30\n')
    const { runnerDir } = writeDetachedStepScripts(
      ['sh', '-e', script],
      runnerTemp
    )
    spawnSync('sh', [path.join(runnerDir, 'launch.sh')])

    const kill = spawnSync('sh', [path.join(runnerDir, 'kill.sh')])
    expect(kill.status).toBe(0)
    // 128 + SIGTERM
    expect(await waitForExitCode(runnerDir)).toBe(143)
  })

  it('quotes command arguments', async () => {
    const { runnerDir } = writeDetachedStepScripts(
      ['sh', '-c', 'echo "$0"', "it's $HOME"],
      runnerTemp
    )
    spawnSync('sh', [path.join(runnerDir, 'launch.sh')])
    expect(await waitForExitCode(runnerDir)).toBe(0)
    expect(fs.readFileSync(path.join(runnerDir, 'out'), 'utf8')).toBe(
      "it's $HOME\n"
    )
  })
})
