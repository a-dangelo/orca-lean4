import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const hooksUrl = pathToFileURL(
  path.join(path.dirname(new URL(import.meta.url).pathname), 'orca-loader-hooks.mjs')
).href

register(hooksUrl)
