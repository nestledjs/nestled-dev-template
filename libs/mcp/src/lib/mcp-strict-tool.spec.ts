import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod-v4'
import { registerStrictTool, strictInput } from './mcp-strict-tool'
import { JsonRequestTransport } from './mcp-transport'

const TARGET = { target: 'draft-2020-12' } as const

/** Calls one tool on a fresh server over the 2025-era JSON transport and returns its result. */
async function callTool(
  register: (server: McpServer) => void,
  name: string,
  args: Record<string, unknown>,
): Promise<any> {
  const server = new McpServer({ name: 'spec', version: '1.0.0' })
  register(server)
  const transport = new JsonRequestTransport()
  await server.connect(transport)
  const initialize = {
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'spec-client', version: '1.0.0' },
    },
  }
  await transport.handleBody(initialize)
  const response: any = await transport.handleBody({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  await server.close()
  return response.result
}

describe('strictInput', () => {
  const schema = z.object({ title: z.string(), limit: z.coerce.number().default(20) })

  it('refuses an argument the schema does not declare, by name', async () => {
    const result = await strictInput(schema)['~standard'].validate({
      title: 'x',
      subprojectId: 'p-1',
    })
    expect(result.issues).toEqual([
      { message: 'Unknown argument "subprojectId"; it takes: title, limit' },
    ])
  })

  it('passes declared arguments, and protocol `_` keys, on to the schema itself', async () => {
    const strict = strictInput(schema)['~standard']
    expect(await strict.validate({ title: 'x', _meta: {} })).toEqual({
      value: { title: 'x', limit: 20 },
    })
    const invalid = (await strict.validate({ title: 1 })) as { issues: unknown[] }
    expect(invalid.issues.length).toBeGreaterThan(0)
  })

  it('says so for a tool that takes no arguments', async () => {
    const result = await strictInput(z.object({}))['~standard'].validate({ id: 'x' })
    expect(result.issues).toEqual([{ message: 'Unknown argument "id"; it takes none' }])
  })

  it('advertises additionalProperties: false, and leaves the output schema alone', () => {
    const strict = strictInput(schema)['~standard']
    expect(strict.jsonSchema.input(TARGET)).toMatchObject({
      type: 'object',
      properties: { title: { type: 'string' } },
      additionalProperties: false,
    })
    expect(strict.jsonSchema.output(TARGET)).toEqual(schema['~standard'].jsonSchema.output(TARGET))
    expect(strict.vendor).toBe('zod')
  })

  it('leaves a schema that already accepts other keys, or is not a plain object, as it was', async () => {
    const passthrough = strictInput(z.object({ a: z.string() }).passthrough())['~standard']
    expect(await passthrough.validate({ a: 'x', b: 'y' })).toEqual({ value: { a: 'x', b: 'y' } })
    expect(passthrough.jsonSchema.input(TARGET)['additionalProperties']).toEqual({})

    const union = strictInput(
      z.union([z.object({ kind: z.literal('a') }), z.object({ kind: z.literal('b') })]),
    )['~standard']
    expect(await union.validate({ kind: 'a', extra: 1 })).toEqual({ value: { kind: 'a' } })
    expect(union.jsonSchema.input(TARGET)['additionalProperties']).toBeUndefined()

    expect(await strictInput(schema)['~standard'].validate('not an object')).toMatchObject({
      issues: expect.any(Array),
    })
  })
})

describe('registerStrictTool', () => {
  const register = (handler: jest.Mock) => (server: McpServer) =>
    registerStrictTool(
      server,
      'update_task',
      { description: 'Update a task', inputSchema: z.object({ taskId: z.string() }) },
      handler,
    )

  it('answers an unknown argument with a tool error naming it, and never runs the tool', async () => {
    const handler = jest.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] }))

    const result = await callTool(register(handler), 'update_task', {
      taskId: 't-1',
      subprojectId: 'p-1',
    })

    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('Unknown argument "subprojectId"; it takes: taskId')
    expect(handler).not.toHaveBeenCalled()
  })

  it('runs the tool with its declared arguments', async () => {
    const handler = jest.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] }))

    const result = await callTool(register(handler), 'update_task', { taskId: 't-1' })

    expect(result.isError).toBeFalsy()
    expect(handler).toHaveBeenCalledWith({ taskId: 't-1' }, expect.anything())
  })

  it('registers a tool without an input schema unchanged', async () => {
    const handler = jest.fn(async () => ({ content: [{ type: 'text' as const, text: 'pong' }] }))
    const result = await callTool(
      server => registerStrictTool(server, 'ping', { description: 'Ping' }, handler),
      'ping',
      {},
    )
    expect(result.content[0].text).toBe('pong')
  })

  it('leaves server.registerTool, used directly, dropping unknown arguments as before', async () => {
    const handler = jest.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] }))

    const result = await callTool(
      server =>
        server.registerTool(
          'update_task',
          { description: 'Update a task', inputSchema: z.object({ taskId: z.string() }) },
          handler,
        ),
      'update_task',
      { taskId: 't-1', subprojectId: 'p-1' },
    )

    expect(result.isError).toBeFalsy()
    expect(handler).toHaveBeenCalledWith({ taskId: 't-1' }, expect.anything())
  })
})
