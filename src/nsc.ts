import * as fs from 'fs'
import * as path from 'path'
import {spawn} from 'child_process'
import * as core from '@actions/core'
import type {Artifact} from './artifacts'

const GITHUB_ARTIFACTS_NAMESPACE = 'github'

function isExecutableFile(
  filePath: string,
  platform: NodeJS.Platform
): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) {
      return false
    }
    if (platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

export function findNscBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const binName = platform === 'win32' ? 'nsc.exe' : 'nsc'
  const candidates: string[] = []

  if (env['NSC_BIN_PATH']) {
    candidates.push(path.join(env['NSC_BIN_PATH'], binName))
  }

  const pathEnv = env['PATH'] || env['Path'] || ''
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir) {
      candidates.push(path.join(dir, binName))
    }
  }

  if (platform === 'win32') {
    candidates.push('C:\\namespace\\nsc\\nsc.exe')
  } else if (platform === 'darwin') {
    candidates.push('/opt/nsc/bin/nsc', '/nsc/bin/nsc')
  } else {
    candidates.push('/nsc/bin/nsc')
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate, platform)) {
      return candidate
    }
  }

  throw new Error(
    `Unable to locate '${binName}' binary in NSC_BIN_PATH, PATH, or standard Namespace locations`
  )
}

export function artifactStoragePath(
  artifact: Pick<Artifact, 'runId' | 'attemptNo' | 'name'>
): string {
  if (!artifact.attemptNo || artifact.attemptNo <= 0) {
    throw new Error(
      `Artifact '${artifact.name}' (run ${artifact.runId}) is missing an attempt number and cannot be downloaded via nsc`
    )
  }
  return `${artifact.runId}/${artifact.attemptNo}/${artifact.name}.zip`
}

export interface DownloadWithNscOptions {
  nscPath?: string
  env?: NodeJS.ProcessEnv
}

export async function downloadArtifactWithNsc(
  artifact: Artifact,
  destPath: string,
  options: DownloadWithNscOptions = {}
): Promise<void> {
  const baseEnv = options.env ?? process.env
  const nscPath = options.nscPath ?? findNscBinary(baseEnv)
  const remotePath = artifactStoragePath(artifact)

  await fs.promises.mkdir(destPath, {recursive: true})

  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    NS_DO_NOT_UPDATE: '1'
  }
  // Stage the temporary archive in RUNNER_TEMP so large artifacts don't fill /tmp.
  if (baseEnv['RUNNER_TEMP']) {
    childEnv['TMPDIR'] = baseEnv['RUNNER_TEMP']
    childEnv['TEMP'] = baseEnv['RUNNER_TEMP']
    childEnv['TMP'] = baseEnv['RUNNER_TEMP']
  }

  const args = [
    'artifact',
    'download',
    '--namespace',
    GITHUB_ARTIFACTS_NAMESPACE,
    '--unpack',
    remotePath,
    destPath
  ]

  core.info(`Downloading artifact '${artifact.name}' to: ${destPath}`)
  core.debug(`Running: ${nscPath} ${args.join(' ')}`)

  await new Promise<void>((resolve, reject) => {
    const child = spawn(nscPath, args, {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    let stdoutRemainder = ''
    const summaryStdout: string[] = []
    const stderrChunks: string[] = []

    const handleStdoutLine = (line: string): void => {
      const trimmed = line.trimEnd()
      if (!trimmed) {
        return
      }
      // nsc --unpack prints a "Created ..." line for every extracted entry.
      if (trimmed.startsWith('Created ')) {
        core.debug(trimmed)
      } else {
        core.info(trimmed)
        summaryStdout.push(trimmed)
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutRemainder += chunk.toString('utf8')
      const lines = stdoutRemainder.split(/\r?\n/)
      stdoutRemainder = lines.pop() ?? ''
      for (const line of lines) {
        handleStdoutLine(line)
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stderrChunks.push(text)
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) {
          core.debug(line)
        }
      }
    })

    child.on('error', err => {
      reject(
        new Error(
          `Failed to start '${nscPath}' for artifact '${artifact.name}': ${err.message}`
        )
      )
    })

    child.on('close', (code, signal) => {
      if (stdoutRemainder) {
        handleStdoutLine(stdoutRemainder)
      }

      if (code === 0) {
        resolve()
        return
      }

      const stderrText = stderrChunks.join('').trim()
      const detail = stderrText || summaryStdout.join('\n')
      if (stderrText) {
        core.error(stderrText)
      }
      const status =
        signal !== null ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`
      reject(
        new Error(
          `nsc artifact download failed for '${artifact.name}' (${status})${
            detail ? `: ${detail}` : ''
          }`
        )
      )
    })
  })
}
