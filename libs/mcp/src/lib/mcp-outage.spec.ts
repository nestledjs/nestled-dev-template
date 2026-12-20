import { InternalServerErrorException, ServiceUnavailableException } from '@nestjs/common'
import { isMcpOutage } from './mcp-outage'

const withCode = (code: string) => Object.assign(new Error('failed'), { code })

describe('isMcpOutage', () => {
  it.each([
    ['a 503 exception', new ServiceUnavailableException()],
    ['a Prisma connection error', withCode('P1001')],
    ['a Prisma start-up error', Object.assign(new Error('x'), { errorCode: 'P1001' })],
    ['a refused connection', withCode('ECONNREFUSED')],
    ['a PostgreSQL shutdown', withCode('57P01')],
    ['a wrapped one', new Error('lookup failed', { cause: withCode('ECONNRESET') })],
    [
      'a connection fetch lost',
      new TypeError('fetch failed', { cause: withCode('UND_ERR_SOCKET') }),
    ],
    ['one of several', new AggregateError([new Error('x'), withCode('ECONNREFUSED')])],
  ])('is true for %s', (_name, error) => {
    expect(isMcpOutage(error)).toBe(true)
  })

  it.each([
    ['an ordinary error', new Error('ECONNREFUSED')],
    ['another exception', new InternalServerErrorException()],
    ['a Prisma query error', withCode('P2002')],
    ['a string', 'P1001'],
    ['nothing', undefined],
  ])('is false for %s', (_name, error) => {
    expect(isMcpOutage(error)).toBe(false)
  })

  it('ends on an error that is its own cause', () => {
    const error = new Error('loop')
    error.cause = error
    expect(isMcpOutage(error)).toBe(false)
  })
})
