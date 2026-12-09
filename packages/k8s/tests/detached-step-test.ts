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
    expect(fs.existsSync(path.join(stepPath, 'pid'))).toBe(true)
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

    const kill = spawnSync('sh', [path.join(stepPath, 'kill.sh')])
    expect(kill.status).toBe(0)
    // 128 + SIGTERM
    expect(await waitForExitCode(stepPath)).toBe(143)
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
