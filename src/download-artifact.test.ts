import {describe, it, beforeEach, afterEach} from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import {AddressInfo} from 'node:net'
import {filterLatest, getListArtifactsUrl, listArtifacts} from './artifacts'
import {
  artifactStoragePath,
  downloadArtifactWithNsc,
  findNscBinary
} from './nsc'
import {run} from './run'

interface RecordedRequest {
  url: string
  authorization?: string
  body: Record<string, unknown>
}

async function startServer(
  handler: (req: RecordedRequest, res: http.ServerResponse) => void
): Promise<{url: string; close: () => Promise<void>}> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      handler(
        {
          url: req.url ?? '',
          authorization: req.headers['authorization'],
          body
        },
        res
      )
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close(err => (err ? reject(err) : resolve()))
      )
  }
}

function writeFakeNsc(dir: string, logFile: string, exitCode = 0): string {
  const binPath = path.join(dir, 'nsc')
  const script = `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
printf 'ENV TMPDIR=%s NS_DO_NOT_UPDATE=%s\\n' "$TMPDIR" "$NS_DO_NOT_UPDATE" >> ${JSON.stringify(
    logFile
  )}
if [ ${exitCode} -ne 0 ]; then
  echo "simulated nsc failure" >&2
  exit ${exitCode}
fi
dest=""
for arg in "$@"; do
  dest="$arg"
done
mkdir -p "$dest"
echo "Created $dest/file.txt"
echo "Downloaded $6 (namespace $4) (12 B). Took 10ms."
printf 'downloaded %s' "$6" > "$dest/file.txt"
`
  fs.writeFileSync(binPath, script, {mode: 0o755})
  return binPath
}

describe('artifacts API client', () => {
  let tmpDir: string
  let tokenFile: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'download-artifact-test-'))
    tokenFile = path.join(tmpDir, 'token.json')
    fs.writeFileSync(tokenFile, JSON.stringify({bearer_token: 'test-token'}))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, {recursive: true, force: true})
  })

  it('builds Connect and fallback Twirp URLs', () => {
    assert.equal(
      getListArtifactsUrl({
        NAMESPACE_ACTIONS_RESULTS_URL:
          'https://private-api.ord.namespaceapis.com/ignored',
        NAMESPACE_ACTIONS_RESULTS_SERVICE:
          'namespace.private.artifacts.v0.ArtifactService'
      }),
      'https://private-api.ord.namespaceapis.com/namespace.private.artifacts.v0.ArtifactService/ListArtifacts'
    )
    assert.equal(
      getListArtifactsUrl({
        NAMESPACE_ACTIONS_RESULTS_URL:
          'https://private-api.ord.namespaceapis.com'
      }),
      'https://private-api.ord.namespaceapis.com/twirp/github.actions.results.api.v1.ArtifactService/ListArtifacts'
    )
  })

  it('lists artifacts using proto snake_case response fields and name_filter', async () => {
    const requests: RecordedRequest[] = []
    const server = await startServer((req, res) => {
      requests.push(req)
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(
        JSON.stringify({
          artifacts: [
            {
              run_id: '12345',
              attempt_no: 2,
              database_id: '1700000000002',
              name: 'my-artifact',
              size: '2048',
              created_at: '2026-12-01T10:00:00Z'
            }
          ]
        })
      )
    })

    try {
      const artifacts = await listArtifacts('12345', {
        nameFilter: 'my-artifact',
        env: {
          NSC_TOKEN_FILE: tokenFile,
          NAMESPACE_ACTIONS_RESULTS_URL: server.url,
          NAMESPACE_ACTIONS_RESULTS_SERVICE:
            'namespace.private.artifacts.v0.ArtifactService'
        }
      })

      assert.equal(requests.length, 1)
      assert.equal(
        requests[0].url,
        '/namespace.private.artifacts.v0.ArtifactService/ListArtifacts'
      )
      assert.equal(requests[0].authorization, 'Bearer test-token')
      assert.deepEqual(requests[0].body, {
        run_id: '12345',
        name_filter: 'my-artifact'
      })

      assert.equal(artifacts.length, 1)
      assert.equal(artifacts[0].name, 'my-artifact')
      assert.equal(artifacts[0].runId, '12345')
      assert.equal(artifacts[0].attemptNo, 2)
      assert.equal(artifacts[0].id, 1700000000002)
      assert.equal(artifacts[0].size, 2048)
      assert.equal(
        artifacts[0].createdAt?.toISOString(),
        '2026-12-01T10:00:00.000Z'
      )
    } finally {
      await server.close()
    }
  })

  it('retries retryable 503 responses and fails fast on 403', async () => {
    let attempts = 0
    const server = await startServer((req, res) => {
      attempts++
      if (req.body['run_id'] === 'retry-run' && attempts === 1) {
        res.writeHead(503, {'Content-Type': 'application/json'})
        res.end(JSON.stringify({message: 'temporary unavailable'}))
        return
      }
      if (req.body['run_id'] === 'forbidden-run') {
        res.writeHead(403, {'Content-Type': 'application/json'})
        res.end(JSON.stringify({message: 'permission denied'}))
        return
      }
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(JSON.stringify({artifacts: []}))
    })

    const env = {
      NSC_TOKEN_FILE: tokenFile,
      NAMESPACE_ACTIONS_RESULTS_URL: server.url,
      NAMESPACE_ACTIONS_RESULTS_SERVICE:
        'namespace.private.artifacts.v0.ArtifactService'
    }

    try {
      const result = await listArtifacts('retry-run', {
        env,
        maxAttempts: 3,
        baseRetryIntervalMs: 10
      })
      assert.deepEqual(result, [])
      assert.equal(attempts, 2)

      attempts = 0
      await assert.rejects(
        () =>
          listArtifacts('forbidden-run', {
            env,
            maxAttempts: 3,
            baseRetryIntervalMs: 10
          }),
        /non-retryable error.*403.*permission denied/
      )
      assert.equal(attempts, 1)
    } finally {
      await server.close()
    }
  })

  it('filterLatest keeps only the newest entry per artifact name', () => {
    const latest = filterLatest([
      {name: 'a', runId: '1', attemptNo: 1, id: 100, size: 10},
      {name: 'b', runId: '1', attemptNo: 1, id: 150, size: 20},
      {name: 'a', runId: '1', attemptNo: 2, id: 200, size: 30}
    ])
    assert.deepEqual(
      latest.map(a => ({name: a.name, attemptNo: a.attemptNo, id: a.id})),
      [
        {name: 'a', attemptNo: 2, id: 200},
        {name: 'b', attemptNo: 1, id: 150}
      ]
    )
  })
})

describe('nsc helper', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'download-artifact-nsc-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, {recursive: true, force: true})
  })

  it('prefers NSC_BIN_PATH over PATH', () => {
    const nscBinDir = path.join(tmpDir, 'nsc-bin')
    const pathBinDir = path.join(tmpDir, 'path-bin')
    fs.mkdirSync(nscBinDir)
    fs.mkdirSync(pathBinDir)
    const preferred = writeFakeNsc(nscBinDir, path.join(tmpDir, 'log1'))
    writeFakeNsc(pathBinDir, path.join(tmpDir, 'log2'))

    const found = findNscBinary(
      {NSC_BIN_PATH: nscBinDir, PATH: pathBinDir},
      'linux'
    )
    assert.equal(found, preferred)
  })

  it('builds storage paths and rejects missing attempt numbers', () => {
    assert.equal(
      artifactStoragePath({runId: '999', attemptNo: 2, name: 'build-out'}),
      '999/2/build-out.zip'
    )
    assert.throws(
      () => artifactStoragePath({runId: '999', attemptNo: 0, name: 'legacy'}),
      /missing an attempt number/
    )
  })

  it('invokes nsc artifact download with --namespace github --unpack and RUNNER_TEMP', async () => {
    const logFile = path.join(tmpDir, 'nsc.log')
    const nscPath = writeFakeNsc(tmpDir, logFile)
    const dest = path.join(tmpDir, 'out')
    const runnerTemp = path.join(tmpDir, 'runner-temp')
    fs.mkdirSync(runnerTemp)

    await downloadArtifactWithNsc(
      {name: 'pkg', runId: '42', attemptNo: 3, id: 1, size: 12},
      dest,
      {nscPath, env: {...process.env, RUNNER_TEMP: runnerTemp}}
    )

    assert.equal(
      fs.readFileSync(path.join(dest, 'file.txt'), 'utf8'),
      'downloaded 42/3/pkg.zip'
    )
    const log = fs.readFileSync(logFile, 'utf8')
    assert.match(
      log,
      new RegExp(
        `artifact download --namespace github --unpack 42/3/pkg\\.zip ${dest.replace(
          /[.*+?^${}()|[\]\\]/g,
          '\\$&'
        )}`
      )
    )
    assert.match(log, new RegExp(`TMPDIR=${runnerTemp} NS_DO_NOT_UPDATE=1`))
  })

  it('surfaces stderr when nsc exits non-zero', async () => {
    const logFile = path.join(tmpDir, 'nsc.log')
    const nscPath = writeFakeNsc(tmpDir, logFile, 1)
    const dest = path.join(tmpDir, 'out')

    await assert.rejects(
      () =>
        downloadArtifactWithNsc(
          {name: 'broken', runId: '42', attemptNo: 1, id: 1, size: 12},
          dest,
          {nscPath}
        ),
      /nsc artifact download failed for 'broken' \(exit code 1\): simulated nsc failure/
    )
  })
})

describe('end-to-end run()', () => {
  let tmpDir: string
  let savedEnv: NodeJS.ProcessEnv

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'download-artifact-e2e-'))
    savedEnv = {...process.env}
  })

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) {
        delete process.env[key]
      }
    }
    Object.assign(process.env, savedEnv)
    fs.rmSync(tmpDir, {recursive: true, force: true})
  })

  it('downloads single artifact (latest attempt), multi-artifact subdirs, and pattern + merge-multiple', async () => {
    const tokenFile = path.join(tmpDir, 'token.json')
    fs.writeFileSync(tokenFile, JSON.stringify({bearer_token: 'tok'}))
    const nscBinDir = path.join(tmpDir, 'bin')
    fs.mkdirSync(nscBinDir)
    const logFile = path.join(tmpDir, 'nsc.log')
    writeFakeNsc(nscBinDir, logFile)

    const server = await startServer((req, res) => {
      const all = [
        {
          run_id: String(req.body['run_id']),
          attempt_no: 1,
          database_id: '100',
          name: 'Artifact-A',
          size: '10'
        },
        {
          run_id: String(req.body['run_id']),
          attempt_no: 2,
          database_id: '200',
          name: 'Artifact-A',
          size: '12'
        },
        {
          run_id: String(req.body['run_id']),
          attempt_no: 1,
          database_id: '150',
          name: 'Artifact-B',
          size: '14'
        },
        {
          run_id: String(req.body['run_id']),
          attempt_no: 1,
          database_id: '160',
          name: 'Other',
          size: '16'
        }
      ]
      const filtered = req.body['name_filter']
        ? all.filter(a => a.name === req.body['name_filter'])
        : all
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(JSON.stringify({artifacts: filtered}))
    })

    const outputFile = path.join(tmpDir, 'github-output')
    fs.writeFileSync(outputFile, '')

    const setBaseEnv = (): void => {
      process.env['NSC_TOKEN_FILE'] = tokenFile
      process.env['NSC_BIN_PATH'] = nscBinDir
      process.env['NAMESPACE_ACTIONS_RESULTS_URL'] = server.url
      process.env['NAMESPACE_ACTIONS_RESULTS_SERVICE'] =
        'namespace.private.artifacts.v0.ArtifactService'
      process.env['GITHUB_RUN_ID'] = '777'
      process.env['GITHUB_OUTPUT'] = outputFile
      delete process.env['INPUT_NAME']
      delete process.env['INPUT_PATH']
      delete process.env['INPUT_PATTERN']
      delete process.env['INPUT_RUN-ID']
      delete process.env['INPUT_GITHUB-TOKEN']
      delete process.env['INPUT_REPOSITORY']
      process.env['INPUT_MERGE-MULTIPLE'] = 'false'
    }

    try {
      // 1. Single artifact picks attempt 2 (highest database_id) and respects run-id override
      setBaseEnv()
      const singleDir = path.join(tmpDir, 'single')
      process.env['INPUT_NAME'] = 'Artifact-A'
      process.env['INPUT_PATH'] = singleDir
      process.env['INPUT_RUN-ID'] = '888'
      await run()
      assert.equal(
        fs.readFileSync(path.join(singleDir, 'file.txt'), 'utf8'),
        'downloaded 888/2/Artifact-A.zip'
      )

      // 2. Download all with merge-multiple=false creates per-artifact subdirectories
      setBaseEnv()
      const multiDir = path.join(tmpDir, 'multi')
      process.env['INPUT_PATH'] = multiDir
      await run()
      assert.equal(
        fs.readFileSync(path.join(multiDir, 'Artifact-A', 'file.txt'), 'utf8'),
        'downloaded 777/2/Artifact-A.zip'
      )
      assert.equal(
        fs.readFileSync(path.join(multiDir, 'Artifact-B', 'file.txt'), 'utf8'),
        'downloaded 777/1/Artifact-B.zip'
      )
      assert.equal(
        fs.readFileSync(path.join(multiDir, 'Other', 'file.txt'), 'utf8'),
        'downloaded 777/1/Other.zip'
      )

      // 3. Pattern filter + merge-multiple=true only downloads matching artifacts into root dir
      setBaseEnv()
      const patternDir = path.join(tmpDir, 'pattern')
      process.env['INPUT_PATH'] = patternDir
      process.env['INPUT_PATTERN'] = 'Artifact-*'
      process.env['INPUT_MERGE-MULTIPLE'] = 'true'
      await run()
      assert.equal(fs.existsSync(path.join(patternDir, 'file.txt')), true)
      assert.equal(fs.existsSync(path.join(patternDir, 'Other')), false)

      // 4. Missing named artifact fails
      setBaseEnv()
      process.env['INPUT_NAME'] = 'Does-Not-Exist'
      process.env['INPUT_PATH'] = path.join(tmpDir, 'missing')
      await assert.rejects(() => run(), /Artifact 'Does-Not-Exist' not found/)
    } finally {
      await server.close()
    }
  })
})
