/* eslint-disable @typescript-eslint/no-unused-vars */
import * as fs from 'fs'
import * as core from '@actions/core'
import { RunScriptStepArgs } from 'hooklib'
import { execPodStepDetached } from '../k8s'
import { writeEntryPointScript } from '../k8s/utils'
import { JOB_CONTAINER_NAME } from './constants'

export async function runScriptStep(
  args: RunScriptStepArgs,
  state,
  responseFile
): Promise<void> {
  const { entryPoint, entryPointArgs, environmentVariables } = args
  const { containerPath, runnerPath } = writeEntryPointScript(
    args.workingDirectory,
    entryPoint,
    entryPointArgs,
    args.prependPath,
    environmentVariables
  )

  args.entryPoint = 'sh'
  args.entryPointArgs = ['-e', containerPath]
  const command = [args.entryPoint, ...args.entryPointArgs]
  try {
    const exitCode = await execPodStepDetached(
      command,
      state.jobPod,
      JOB_CONTAINER_NAME
    )
    if (exitCode !== 0) {
      throw new Error(
        `command terminated with non-zero exit code: error executing command [${command.join(
          ' '
        )}], exit code ${exitCode}`
      )
    }
  } catch (err) {
    core.debug(`execPodStepDetached failed: ${JSON.stringify(err)}`)
    const message =
      (err as any)?.response?.body?.message || (err as Error)?.message || err
    throw new Error(`failed to run script step: ${message}`)
  } finally {
    fs.rmSync(runnerPath)
  }
}
