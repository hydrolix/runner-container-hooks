import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as stream from 'stream'
import { spawnSync } from 'child_process'
import {
  FileTail,
  readDetachedStepExitCode,
  writeDetachedStepScripts
} from '../src/k8s/detached-step'

async function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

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

    const output = collect()
    const tail = new FileTail(path.join(runnerDir, 'out'), output.out)
    await sleep(300)
    tail.pump()
    expect(output.text()).toBe('line one\nto stderr\n')

    expect(await waitForExitCode(runnerDir)).toBe(3)
    tail.finish()
    expect(output.text()).toBe('line one\nto stderr\nline two\n')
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

  it('starts the step only once when launched again', async () => {
    const script = path.join(runnerTemp, 'step.sh')
    fs.writeFileSync(script, 'echo ran >>"$0.count"\n')
    const { runnerDir } = writeDetachedStepScripts(
      ['sh', '-e', script],
      runnerTemp
    )
    expect(spawnSync('sh', [path.join(runnerDir, 'launch.sh')]).status).toBe(0)
    expect(spawnSync('sh', [path.join(runnerDir, 'launch.sh')]).status).toBe(0)
    expect(await waitForExitCode(runnerDir)).toBe(0)
    await sleep(200)
    expect(fs.readFileSync(`${script}.count`, 'utf8')).toBe('ran\n')
  })

  it('throws when the exit code file cannot be read', () => {
    const runnerDir = path.join(runnerTemp, 'unreadable')
    fs.mkdirSync(path.join(runnerDir, 'rc'), { recursive: true })
    expect(() => readDetachedStepExitCode(runnerDir)).toThrow()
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
