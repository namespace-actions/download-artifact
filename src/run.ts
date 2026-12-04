import * as os from 'os'
import * as path from 'path'
import * as core from '@actions/core'
import {Minimatch} from 'minimatch'
import {Inputs, Outputs} from './constants'
import {Artifact, filterLatest, listArtifacts} from './artifacts'
import {downloadArtifactWithNsc, findNscBinary} from './nsc'

const PARALLEL_DOWNLOADS = 5

export const chunk = <T>(arr: T[], n: number): T[][] =>
  arr.reduce((acc, cur, i) => {
    const index = Math.floor(i / n)
    acc[index] = [...(acc[index] || []), cur]
    return acc
  }, [] as T[][])

export async function run(): Promise<void> {
  const inputs = {
    name: core.getInput(Inputs.Name, {required: false}),
    path: core.getInput(Inputs.Path, {required: false}),
    token: core.getInput(Inputs.GitHubToken, {required: false}),
    repository: core.getInput(Inputs.Repository, {required: false}),
    runID: core.getInput(Inputs.RunID, {required: false}),
    pattern: core.getInput(Inputs.Pattern, {required: false}),
    mergeMultiple: core.getBooleanInput(Inputs.MergeMultiple, {required: false})
  }

  if (!inputs.path) {
    inputs.path = process.env['GITHUB_WORKSPACE'] || process.cwd()
  }

  if (inputs.path.startsWith('~')) {
    inputs.path = inputs.path.replace('~', os.homedir())
  }

  const isSingleArtifactDownload = !!inputs.name
  const resolvedPath = path.resolve(inputs.path)
  core.debug(`Resolved path is ${resolvedPath}`)

  if (inputs.token) {
    const [repositoryOwner, repositoryName] = inputs.repository.split('/')
    if (!repositoryOwner || !repositoryName) {
      throw new Error(
        `Invalid repository: '${inputs.repository}'. Must be in format owner/repo`
      )
    }
  }

  const runId = inputs.runID || process.env['GITHUB_RUN_ID'] || ''
  if (!runId) {
    throw new Error(
      'Unable to determine workflow run ID: neither run-id input nor GITHUB_RUN_ID is set'
    )
  }

  let artifacts: Artifact[] = []

  if (isSingleArtifactDownload) {
    core.info('Downloading single artifact')

    const matching = filterLatest(
      await listArtifacts(runId, {nameFilter: inputs.name})
    )
    const targetArtifact = matching.find(
      artifact => artifact.name === inputs.name
    )

    if (!targetArtifact) {
      throw new Error(`Artifact '${inputs.name}' not found`)
    }

    core.debug(
      `Found named artifact '${inputs.name}' (ID: ${targetArtifact.id}, Size: ${targetArtifact.size})`
    )

    artifacts = [targetArtifact]
  } else {
    const allArtifacts = filterLatest(await listArtifacts(runId))
    artifacts = allArtifacts

    core.debug(`Found ${artifacts.length} artifacts in run`)

    if (inputs.pattern) {
      core.info(`Filtering artifacts by pattern '${inputs.pattern}'`)
      const matcher = new Minimatch(inputs.pattern)
      artifacts = artifacts.filter(artifact => matcher.match(artifact.name))
      core.debug(
        `Filtered from ${allArtifacts.length} to ${artifacts.length} artifacts`
      )
    } else {
      core.info(
        'No input name or pattern filtered specified, downloading all artifacts'
      )
      if (!inputs.mergeMultiple) {
        core.info(
          'An extra directory with the artifact name will be created for each download'
        )
      }
    }
  }

  if (artifacts.length) {
    const nscPath = findNscBinary()
    core.info('Preparing to download the following artifacts:')
    for (const artifact of artifacts) {
      core.info(
        `- ${artifact.name} (ID: ${artifact.id}, Size: ${artifact.size})`
      )
    }

    const chunkedArtifacts = chunk(artifacts, PARALLEL_DOWNLOADS)
    for (const batch of chunkedArtifacts) {
      await Promise.all(
        batch.map(artifact =>
          downloadArtifactWithNsc(
            artifact,
            isSingleArtifactDownload || inputs.mergeMultiple
              ? resolvedPath
              : path.join(resolvedPath, artifact.name),
            {nscPath}
          )
        )
      )
    }
  }

  core.info(`Total of ${artifacts.length} artifact(s) downloaded`)
  core.setOutput(Outputs.DownloadPath, resolvedPath)
  core.info('Download artifact has finished successfully')
}
