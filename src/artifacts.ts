import * as fs from 'fs'
import * as core from '@actions/core'

export interface Artifact {
  name: string
  runId: string
  attemptNo: number
  id: number
  size: number
  createdAt?: Date
}

interface RawTimestamp {
  seconds?: string | number
  nanos?: number
}

interface RawArtifact {
  name?: string
  run_id?: string
  runId?: string
  attempt_no?: number | string
  attemptNo?: number | string
  database_id?: string | number
  databaseId?: string | number
  size?: string | number
  created_at?: string | RawTimestamp
  createdAt?: string | RawTimestamp
}

interface RawListArtifactsResponse {
  artifacts?: RawArtifact[]
  message?: string
  msg?: string
}

export interface ListArtifactsOptions {
  nameFilter?: string
  env?: NodeJS.ProcessEnv
  maxAttempts?: number
  baseRetryIntervalMs?: number
  retryMultiplier?: number
}

const DEFAULT_MAX_ATTEMPTS = 5
const DEFAULT_BASE_RETRY_MS = 3000
const DEFAULT_RETRY_MULTIPLIER = 1.5
const REQUEST_TIMEOUT_MS = 30_000
const RETRYABLE_STATUS_CODES = [429, 500, 502, 503, 504]

export function getNamespaceToken(
  env: NodeJS.ProcessEnv = process.env
): string {
  const tokenFile = env['NSC_TOKEN_FILE']
  if (!tokenFile) {
    throw new Error('Unable to get the NSC_TOKEN_FILE env variable')
  }
  const tokenJSON = fs.readFileSync(tokenFile, 'utf8')
  const parsed = JSON.parse(tokenJSON) as {bearer_token?: string}
  if (!parsed.bearer_token) {
    throw new Error(`No bearer_token found in ${tokenFile}`)
  }
  return parsed.bearer_token
}

export function getListArtifactsUrl(
  env: NodeJS.ProcessEnv = process.env
): string {
  const resultsUrl = env['NAMESPACE_ACTIONS_RESULTS_URL']
  if (!resultsUrl) {
    throw new Error(
      'Unable to get the NAMESPACE_ACTIONS_RESULTS_URL env variable'
    )
  }

  const origin = new URL(resultsUrl).origin
  const namespaceService = env['NAMESPACE_ACTIONS_RESULTS_SERVICE']
  if (namespaceService) {
    return new URL(`/${namespaceService}/ListArtifacts`, origin).href
  }

  return new URL(
    '/twirp/github.actions.results.api.v1.ArtifactService/ListArtifacts',
    origin
  ).href
}

function parseTimestamp(value?: string | RawTimestamp): Date | undefined {
  if (!value) {
    return undefined
  }
  if (typeof value === 'string') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? undefined : parsed
  }
  if (value.seconds !== undefined) {
    const ms =
      Number(value.seconds) * 1000 + Math.floor(Number(value.nanos ?? 0) / 1e6)
    return new Date(ms)
  }
  return undefined
}

function parseArtifact(raw: RawArtifact, fallbackRunId: string): Artifact {
  return {
    name: raw.name ?? '',
    runId: raw.run_id ?? raw.runId ?? fallbackRunId,
    attemptNo: Number(raw.attempt_no ?? raw.attemptNo ?? 0),
    id: Number(raw.database_id ?? raw.databaseId ?? 0),
    size: Number(raw.size ?? 0),
    createdAt: parseTimestamp(raw.created_at ?? raw.createdAt)
  }
}

function getRetryDelayMs(
  attempt: number,
  baseMs: number,
  multiplier: number
): number {
  if (attempt === 0) {
    return baseMs
  }
  const minTime = baseMs * multiplier ** attempt
  const maxTime = minTime * multiplier
  return Math.trunc(Math.random() * (maxTime - minTime) + minTime)
}

export async function listArtifacts(
  runId: string,
  options: ListArtifactsOptions = {}
): Promise<Artifact[]> {
  const env = options.env ?? process.env
  const token = getNamespaceToken(env)
  const url = getListArtifactsUrl(env)
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const baseRetryIntervalMs =
    options.baseRetryIntervalMs ?? DEFAULT_BASE_RETRY_MS
  const retryMultiplier = options.retryMultiplier ?? DEFAULT_RETRY_MULTIPLIER

  const requestBody: Record<string, string> = {run_id: runId}
  if (options.nameFilter) {
    requestBody['name_filter'] = options.nameFilter
  }

  core.debug(`[Request] ListArtifacts ${url}`)

  let lastError = 'Request failed'
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let isRetryable = false

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })

      const rawBody = await response.text()
      core.debug(`[Response] - ${response.status}`)

      let body: RawListArtifactsResponse = {}
      if (rawBody) {
        try {
          body = JSON.parse(rawBody) as RawListArtifactsResponse
        } catch {
          if (response.ok) {
            throw new Error(`Invalid JSON response from ListArtifacts`)
          }
        }
      }

      if (response.ok) {
        return (body.artifacts ?? []).map(raw => parseArtifact(raw, runId))
      }

      isRetryable = RETRYABLE_STATUS_CODES.includes(response.status)
      const detail = body.message || body.msg || rawBody
      lastError = `Failed request: (${response.status}) ${response.statusText}${
        detail ? `: ${detail}` : ''
      }`
    } catch (error) {
      isRetryable = true
      lastError = error instanceof Error ? error.message : String(error)
    }

    if (!isRetryable) {
      throw new Error(
        `Failed to ListArtifacts: Received non-retryable error: ${lastError}`
      )
    }

    if (attempt + 1 === maxAttempts) {
      throw new Error(
        `Failed to ListArtifacts after ${maxAttempts} attempts: ${lastError}`
      )
    }

    const delayMs = getRetryDelayMs(
      attempt,
      baseRetryIntervalMs,
      retryMultiplier
    )
    core.info(
      `Attempt ${
        attempt + 1
      } of ${maxAttempts} failed with error: ${lastError}. Retrying request in ${delayMs} ms...`
    )
    await new Promise(resolve => setTimeout(resolve, delayMs))
  }

  throw new Error(`Failed to ListArtifacts: ${lastError}`)
}

export function filterLatest(artifacts: Artifact[]): Artifact[] {
  const sorted = [...artifacts].sort((a, b) => {
    if (b.id !== a.id) {
      return b.id - a.id
    }
    return (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0)
  })

  const latest: Artifact[] = []
  const seen: Record<string, boolean> = {}
  for (const artifact of sorted) {
    if (!seen[artifact.name]) {
      latest.push(artifact)
      seen[artifact.name] = true
    }
  }
  return latest
}
