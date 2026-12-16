import type { Context } from 'hono'
import { Hono } from 'hono'
import { validator } from 'hono/validator'

type Role = 'user' | 'assistant'

type Conversation = {
  id: string
  title: string
  systemPrompt: string | null
  createdAt: string
}

type Message = {
  id: string
  conversationId: string
  role: Role
  content: string
  createdAt: string
}

type ValidationIssue = { field: string; message: string }

type CreateConversationInput = { title: string; systemPrompt: string | null }
type CreateMessageInput = { role: Role; content: string }

// In-memory store for the scaffold. Swap for a database before production:
// state is lost on restart and not shared between processes.
const conversations = new Map<string, Conversation>()
const messagesByConversation = new Map<string, Message[]>()

const MODELS = [
  { id: 'deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek' },
  { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', provider: 'deepseek' },
]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const validationError = (c: Context, issues: ValidationIssue[]) =>
  c.json({ error: 'Validation failed', issues }, 400)

const notFound = (c: Context, message: string) =>
  c.json({ error: 'Not Found', message }, 404)

const parseCreateConversation = (
  value: unknown
): { input: CreateConversationInput } | { issues: ValidationIssue[] } => {
  if (!isRecord(value)) {
    return { issues: [{ field: 'body', message: 'Expected a JSON object' }] }
  }

  const { title, systemPrompt } = value
  const issues: ValidationIssue[] = []

  if (typeof title !== 'string') {
    issues.push({ field: 'title', message: 'title is required and must be a string' })
  } else if (title.trim().length === 0 || title.trim().length > 100) {
    issues.push({ field: 'title', message: 'title must be between 1 and 100 characters' })
  }

  if (systemPrompt !== undefined && systemPrompt !== null) {
    if (typeof systemPrompt !== 'string' || systemPrompt.length > 1000) {
      issues.push({
        field: 'systemPrompt',
        message: 'systemPrompt must be a string of at most 1000 characters',
      })
    }
  }

  if (issues.length > 0) return { issues }

  return {
    input: {
      title: typeof title === 'string' ? title.trim() : '',
      systemPrompt: typeof systemPrompt === 'string' ? systemPrompt : null,
    },
  }
}

const parseCreateMessage = (
  value: unknown
): { input: CreateMessageInput } | { issues: ValidationIssue[] } => {
  if (!isRecord(value)) {
    return { issues: [{ field: 'body', message: 'Expected a JSON object' }] }
  }

  const { role, content } = value
  const issues: ValidationIssue[] = []

  if (role !== 'user' && role !== 'assistant') {
    issues.push({ field: 'role', message: "role must be 'user' or 'assistant'" })
  }

  if (typeof content !== 'string') {
    issues.push({ field: 'content', message: 'content is required and must be a string' })
  } else if (content.trim().length === 0 || content.length > 2000) {
    issues.push({ field: 'content', message: 'content must be between 1 and 2000 characters' })
  }

  if (issues.length > 0) return { issues }

  return {
    input: {
      role: role === 'assistant' ? 'assistant' : 'user',
      content: typeof content === 'string' ? content : '',
    },
  }
}

export const api = new Hono()

api.get('/health', (c) =>
  c.json({
    status: 'ok',
    service: 'ai-assistant-template',
    version: '0.1.0',
    uptimeSeconds: Math.round(process.uptime()),
  })
)

api.get('/models', (c) => c.json({ models: MODELS }))

api.get('/conversations', (c) => {
  const rawLimit = c.req.query('limit')
  const limit = rawLimit === undefined ? 20 : Number(rawLimit)

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return validationError(c, [
      { field: 'limit', message: 'limit must be an integer between 1 and 100' },
    ])
  }

  const all = [...conversations.values()]
  return c.json({ conversations: all.slice(0, limit), total: all.length })
})

api.post(
  '/conversations',
  validator('json', (value, c) => {
    const parsed = parseCreateConversation(value)
    if ('issues' in parsed) return validationError(c, parsed.issues)
    return parsed.input
  }),
  (c) => {
    const input = c.req.valid('json')
    const conversation: Conversation = {
      id: crypto.randomUUID(),
      title: input.title,
      systemPrompt: input.systemPrompt,
      createdAt: new Date().toISOString(),
    }

    conversations.set(conversation.id, conversation)

    return c.json(conversation, 201, {
      Location: `/api/conversations/${conversation.id}`,
    })
  }
)

api.get('/conversations/:id', (c) => {
  const conversation = conversations.get(c.req.param('id'))
  return conversation ? c.json(conversation) : notFound(c, 'Conversation not found')
})

api.delete('/conversations/:id', (c) => {
  const id = c.req.param('id')
  if (!conversations.delete(id)) return notFound(c, 'Conversation not found')

  messagesByConversation.delete(id)
  return c.body(null, 204)
})

api.get('/conversations/:id/messages', (c) => {
  const id = c.req.param('id')
  if (!conversations.has(id)) return notFound(c, 'Conversation not found')

  const messages = messagesByConversation.get(id) ?? []
  return c.json({ messages, total: messages.length })
})

api.post(
  '/conversations/:id/messages',
  validator('json', (value, c) => {
    const parsed = parseCreateMessage(value)
    if ('issues' in parsed) return validationError(c, parsed.issues)
    return parsed.input
  }),
  (c) => {
    const conversationId = c.req.param('id')
    if (!conversations.has(conversationId)) {
      return notFound(c, 'Conversation not found')
    }

    const input = c.req.valid('json')
    const message: Message = {
      id: crypto.randomUUID(),
      conversationId,
      role: input.role,
      content: input.content,
      createdAt: new Date().toISOString(),
    }

    const messages = messagesByConversation.get(conversationId) ?? []
    messages.push(message)
    messagesByConversation.set(conversationId, messages)

    return c.json(message, 201)
  }
)
