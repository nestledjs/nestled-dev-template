import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const lines = readFileSync(join(root, '.env.example'), 'utf8').split('\n')

// The last uncommented assignment of a name, as dotenv reads the file.
const value = name =>
  lines
    .filter(line => line.startsWith(`${name}=`))
    .map(line => line.slice(name.length + 1))
    .at(-1)

// `cp .env.example .env` is the documented first step, so whatever the example assigns is what an
// installation runs with until somebody changes it.
describe('.env.example ships no secret and no data-logging switch', () => {
  for (const name of ['JWT_SECRET', 'API_COOKIE_SECRET', 'TWO_FACTOR_ENCRYPTION_KEY']) {
    it(`${name} is empty, with the command that generates one beside it`, () => {
      assert.equal(value(name), '', `${name} must be assigned no value`)
      const at = lines.findLastIndex(line => line.startsWith(`${name}=`))
      const comment = []
      for (let i = at - 1; i >= 0 && lines[i].startsWith('#'); i--) comment.push(lines[i])
      assert.match(comment.join('\n'), /openssl rand -hex 32/)
    })
  }

  it('leaves Prisma query logging off', () => {
    assert.equal(value('LOG_PRISMA_QUERIES'), 'false')
  })

  it('runs in development mode, where empty secrets are allowed', () => {
    assert.equal(value('NODE_ENV'), 'development')
  })
})
