import * as core from '@actions/core'
import {run} from './run'

run().catch(err =>
  core.setFailed(`Unable to download artifact(s): ${err.message}`)
)
