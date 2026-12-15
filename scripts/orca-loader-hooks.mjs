import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const shimPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'orca-testing-shim.mjs')
const shimUrl = pathToFileURL(shimPath).href

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'orca/testing') {
    return { url: shimUrl, shortCircuit: true }
  }
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !path.extname(specifier) && context.parentURL) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL))
    for (const ext of ['.ts', '.mts', '.js', '.mjs']) {
      const candidate = path.resolve(parentDir, specifier + ext)
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true }
      }
    }
  }
  return nextResolve(specifier, context)
}
