import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ClerkDeviceAuth,
  ClerkDeviceAuthError,
  type ClerkDevicePollResult,
} from '../src/clerk/device-auth.js'
import { createTelegramRoutes } from '../src/routes/telegram.js'
import { buildTelegramUpgradeMessage } from '../src/telegram/billing.js'
import {
  buildTelegramConnectMessage,
  type TelegramLinkTaskPayload,
} from '../src/telegram/link.js'
import { runTelegramLink } from '../src/telegram/link-flow.js'

const ISSUER = 'https://clerk.example.test'
const CLIENT_ID = 'client_public_123'
const SECRET = 'telegram-ingress-secret'
const BILLING_URL = 'https://accounts.example.test/user/billing'

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const metadata = {
  issuer: ISSUER,
  device_authorization_endpoint: `${ISSUER}/oauth/device_authorization`,
  token_endpoint: `${ISSUER}/oauth/token`,
  userinfo_endpoint: `${ISSUER}/oauth/userinfo`,
}

const privateUpdate = (overrides: Record<string, unknown> = {}) => ({
  update_id: 1000,
  message: {
    message_id: 42,
    date: 1_735_689_600,
    chat: { id: 1234, type: 'private' },
    from: { id: 1234, is_bot: false, first_name: 'Test', username: 'test' },
    text: 'hello',
    ...overrides,
  },
})

test('Clerk device auth discovers endpoints, starts a public-client request, and polls', async () => {
  const requests: { url: string; init?: RequestInit }[] = []
  const tokenResponses = [
    json({ error: 'authorization_pending' }, 400),
    json({ error: 'slow_down' }, 400),
    json({ access_token: 'access-token', token_type: 'Bearer' }, 200),
  ]

  const auth = new ClerkDeviceAuth({
    issuerUrl: ISSUER,
    clientId: CLIENT_ID,
    fetchImpl: async (url, init) => {
      requests.push({ url, init })
      if (url.endsWith('/.well-known/openid-configuration')) return json(metadata)
      if (url.endsWith('/oauth/device_authorization')) {
        return json({
          device_code: 'device-code',
          user_code: 'BCDF-GHJK',
          verification_uri: `${ISSUER}/device`,
          verification_uri_complete: `${ISSUER}/device?user_code=BCDF-GHJK`,
          expires_in: 600,
          interval: 5,
        })
      }
      if (url.endsWith('/oauth/token')) {
        return tokenResponses.shift()!
      }
      if (url.endsWith('/oauth/userinfo')) {
        return json({ sub: 'user_abc', user_id: 'user_abc' })
      }
      throw new Error(`unexpected URL: ${url}`)
    },
  })

  const started = await auth.start()
  assert.deepEqual(started, {
    deviceCode: 'device-code',
    userCode: 'BCDF-GHJK',
    verificationUri: `${ISSUER}/device`,
    verificationUriComplete: `${ISSUER}/device?user_code=BCDF-GHJK`,
    expiresIn: 600,
    interval: 5,
  })

  const startBody = new URLSearchParams(String(requests[1]!.init?.body))
  assert.equal(startBody.get('client_id'), CLIENT_ID)
  assert.equal(startBody.get('scope'), 'openid profile email')
  assert.equal(startBody.has('client_secret'), false)

  assert.deepEqual(await auth.poll('device-code'), { status: 'pending' })
  assert.deepEqual(await auth.poll('device-code'), { status: 'slow_down' })
  assert.deepEqual(await auth.poll('device-code'), {
    status: 'approved',
    accessToken: 'access-token',
  })

  const tokenBody = new URLSearchParams(String(requests[4]!.init?.body))
  assert.equal(tokenBody.get('client_id'), CLIENT_ID)
  assert.equal(tokenBody.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code')
  assert.equal(tokenBody.get('device_code'), 'device-code')

  assert.equal(await auth.userInfo('access-token'), 'user_abc')
  assert.equal(
    new Headers(requests.at(-1)!.init?.headers).get('authorization'),
    'Bearer access-token'
  )
  // Discovery is cached for the life of the client.
  assert.equal(
    requests.filter((request) => request.url.endsWith('/.well-known/openid-configuration'))
      .length,
    1
  )
})

test('Clerk device auth surfaces a terminal OAuth error without exposing the device code', async () => {
  const auth = new ClerkDeviceAuth({
    issuerUrl: ISSUER,
    clientId: CLIENT_ID,
    fetchImpl: async (url) => {
      if (url.endsWith('/.well-known/openid-configuration')) return json(metadata)
      return json({ error: 'invalid_client', error_description: 'Unknown client' }, 400)
    },
  })

  await assert.rejects(
    () => auth.poll('PRIVATE-DEVICE-CODE'),
    (error: unknown) => {
      assert.ok(error instanceof ClerkDeviceAuthError)
      assert.equal(error.code, 'invalid_client')
      assert.equal(error.retryable, false)
      assert.doesNotMatch(error.message, /PRIVATE-DEVICE-CODE/)
      return true
    }
  )
})

test('the link flow waits, handles slow_down, links the user, and confirms in Telegram', async () => {
  let currentTime = 0
  const waits: number[] = []
  const polls: ClerkDevicePollResult[] = [
    { status: 'pending' },
    { status: 'slow_down' },
    { status: 'approved', accessToken: 'access-token' },
  ]
  const linked: { platform: string; externalUserId: string; clerkUserId: string }[] = []
  const notified: { chatId: number | string; message: string }[] = []

  const outcome = await runTelegramLink(
    {
      telegramUserId: '1234',
      telegramChatId: 1234,
      replyToMessageId: 42,
      deviceCode: 'device-code',
      intervalSeconds: 5,
      expiresAt: new Date(600_000).toISOString(),
    },
    {
      auth: {
        poll: async () => polls.shift() ?? { status: 'expired' },
        userInfo: async (token) => {
          assert.equal(token, 'access-token')
          return 'user_abc'
        },
      },
      link: async (input) => {
        linked.push(input)
      },
      notify: async (target, message) => {
        notified.push({ chatId: target.chatId, message })
      },
      wait: async (seconds) => {
        waits.push(seconds)
        currentTime += seconds * 1000
      },
      now: () => currentTime,
    }
  )

  assert.deepEqual(waits, [5, 5, 10])
  assert.deepEqual(outcome, { status: 'linked', clerkUserId: 'user_abc' })
  assert.deepEqual(linked, [
    { platform: 'telegram', externalUserId: '1234', clerkUserId: 'user_abc' },
  ])
  assert.equal(notified.length, 1)
  assert.equal(notified[0]?.chatId, 1234)
  assert.match(notified[0]!.message, /connected/i)
})

test('the link flow stops without saving when the user denies access', async () => {
  let linked = false
  let currentTime = 0

  const outcome = await runTelegramLink(
    {
      telegramUserId: '1234',
      telegramChatId: 1234,
      replyToMessageId: 42,
      deviceCode: 'device-code',
      intervalSeconds: 5,
      expiresAt: new Date(600_000).toISOString(),
    },
    {
      auth: {
        poll: async () => ({ status: 'denied' }),
        userInfo: async () => {
          throw new Error('userinfo should not be called')
        },
      },
      link: async () => {
        linked = true
      },
      wait: async (seconds) => {
        currentTime += seconds * 1000
      },
      now: () => currentTime,
    }
  )

  assert.deepEqual(outcome, { status: 'denied' })
  assert.equal(linked, false)
})

test('builds a connect reply with the verification link and short code', () => {
  const text = buildTelegramConnectMessage({
    userCode: 'BCDF-GHJK',
    verificationUri: 'https://accounts.example.test/device',
    verificationUriComplete: 'https://accounts.example.test/device?user_code=BCDF-GHJK',
    expiresIn: 600,
  })

  assert.match(text, /Open: https:\/\/accounts\.example\.test\/device\n/)
  assert.match(text, /https:\/\/accounts\.example\.test\/device\?user_code=BCDF-GHJK/)
  assert.match(text, /Code: BCDF-GHJK/)
  assert.match(text, /Sign in with Google/)
  assert.match(text, /10 minutes/)
})

test('builds the Pro upgrade reply with the hosted billing link', () => {
  const text = buildTelegramUpgradeMessage(BILLING_URL)

  assert.match(text, /Pro plan/)
  assert.match(text, /\$9\/month/)
  assert.ok(text.includes(BILLING_URL))
})

const routeApp = (overrides: Parameters<typeof createTelegramRoutes>[0] = {}) => {
  const calls = {
    lookups: [] as string[],
    planChecks: [] as { clerkUserId: string; planSlug: string }[],
    forwarded: [] as { update: Record<string, unknown>; clerkUserId: string }[],
    linkTasks: [] as TelegramLinkTaskPayload[],
    replies: [] as { chatId: number | string; text: string }[],
    events: [] as string[],
  }

  const app = createTelegramRoutes({
    getWebhookSecret: () => SECRET,
    lookupClerkUserId: async (externalUserId) => {
      calls.lookups.push(externalUserId)
      return null
    },
    hasActiveClerkPlan: async (clerkUserId, planSlug) => {
      calls.planChecks.push({ clerkUserId, planSlug })
      return true
    },
    getBillingPortalUrl: () => BILLING_URL,
    startDeviceAuthorization: async () => ({
      deviceCode: 'device-code',
      userCode: 'BCDF-GHJK',
      verificationUri: 'https://accounts.example.test/device',
      verificationUriComplete: 'https://accounts.example.test/device?user_code=BCDF-GHJK',
      expiresIn: 600,
      interval: 5,
    }),
    triggerLinkTask: async (payload) => {
      calls.events.push('link')
      calls.linkTasks.push(payload)
    },
    sendReply: async (target, text) => {
      calls.events.push('reply')
      calls.replies.push({ chatId: target.chatId, text })
    },
    forwardUpdate: async (update, clerkUserId) => {
      calls.events.push('forward')
      calls.forwarded.push({ update, clerkUserId })
      return json({ ok: true })
    },
    now: () => 0,
    ...overrides,
  })

  return { app, calls }
}

const postUpdate = (app: ReturnType<typeof routeApp>['app'], body: unknown, secret = SECRET) =>
  app.request('/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(secret === '' ? {} : { 'x-telegram-bot-api-secret-token': secret }),
    },
    body: JSON.stringify(body),
  })

test('telegram route rejects a missing or wrong secret before looking anything up', async () => {
  const { app, calls } = routeApp()

  const missing = await postUpdate(app, privateUpdate(), '')
  assert.equal(missing.status, 401)

  const wrong = await postUpdate(app, privateUpdate(), 'wrong-secret')
  assert.equal(wrong.status, 401)
  assert.deepEqual(calls.lookups, [])
  assert.equal(calls.events.length, 0)
})

test('telegram route ignores group chats and non-message updates', async () => {
  const { app, calls } = routeApp()

  const group = await postUpdate(
    app,
    privateUpdate({ chat: { id: -100, type: 'group' } })
  )
  assert.equal(group.status, 200)
  assert.deepEqual(await group.json(), { ok: true, ignored: true })

  const callback = await postUpdate(app, { update_id: 5, callback_query: {} })
  assert.equal(callback.status, 200)
  assert.deepEqual(calls.lookups, [])
  assert.equal(calls.events.length, 0)
})

test('telegram route forwards a linked private-chat update with the Clerk user id', async () => {
  const { app, calls } = routeApp({
    lookupClerkUserId: async (externalUserId) => {
      calls.lookups.push(externalUserId)
      return 'user_abc'
    },
  })
  const update = privateUpdate()

  const response = await postUpdate(app, update)

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true })
  assert.deepEqual(calls.lookups, ['1234'])
  assert.deepEqual(calls.planChecks, [{ clerkUserId: 'user_abc', planSlug: 'pro' }])
  assert.equal(calls.forwarded.length, 1)
  assert.equal(calls.forwarded[0]?.clerkUserId, 'user_abc')
  assert.deepEqual(calls.forwarded[0]?.update, update)
  assert.equal(calls.linkTasks.length, 0)
  assert.equal(calls.replies.length, 0)
})

test('telegram route returns a retryable error when forwarding to Trigger fails', async () => {
  const { app, calls } = routeApp({
    lookupClerkUserId: async () => 'user_abc',
    forwardUpdate: async (update, clerkUserId) => {
      calls.forwarded.push({ update, clerkUserId })
      return json({ error: 'nope' }, 503)
    },
  })

  const response = await postUpdate(app, privateUpdate())

  assert.equal(response.status, 502)
  assert.equal(calls.forwarded.length, 1)
})

test('telegram route replies with the hosted billing link when a linked user is not on Pro', async () => {
  const { app, calls } = routeApp({
    lookupClerkUserId: async (externalUserId) => {
      calls.lookups.push(externalUserId)
      return 'user_abc'
    },
    hasActiveClerkPlan: async (clerkUserId, planSlug) => {
      calls.planChecks.push({ clerkUserId, planSlug })
      return false
    },
  })

  const response = await postUpdate(app, privateUpdate())

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true })
  assert.deepEqual(calls.lookups, ['1234'])
  assert.deepEqual(calls.planChecks, [{ clerkUserId: 'user_abc', planSlug: 'pro' }])
  assert.equal(calls.forwarded.length, 0)
  assert.equal(calls.linkTasks.length, 0)
  assert.equal(calls.replies.length, 1)
  assert.equal(calls.replies[0]?.chatId, 1234)
  assert.ok(calls.replies[0]!.text.includes(BILLING_URL))
})

test('telegram route returns a retryable error when Clerk billing lookup fails', async () => {
  const { app, calls } = routeApp({
    lookupClerkUserId: async () => 'user_abc',
    hasActiveClerkPlan: async () => {
      throw new Error('Clerk unavailable')
    },
  })

  const response = await postUpdate(app, privateUpdate())

  assert.equal(response.status, 502)
  assert.equal(calls.forwarded.length, 0)
  assert.equal(calls.replies.length, 0)
})

test('telegram route starts device auth, schedules the link task, and sends the connect reply', async () => {
  const { app, calls } = routeApp()

  const response = await postUpdate(app, privateUpdate())

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true })
  assert.deepEqual(calls.lookups, ['1234'])
  assert.equal(calls.planChecks.length, 0)
  assert.equal(calls.forwarded.length, 0)
  assert.deepEqual(calls.events, ['link', 'reply'])
  assert.deepEqual(calls.linkTasks, [
    {
      telegramUserId: '1234',
      telegramChatId: 1234,
      replyToMessageId: 42,
      deviceCode: 'device-code',
      intervalSeconds: 5,
      expiresAt: new Date(600_000).toISOString(),
    },
  ])
  assert.equal(calls.replies[0]?.chatId, 1234)
  assert.match(calls.replies[0]!.text, /BCDF-GHJK/)
  assert.match(calls.replies[0]!.text, /user_code=BCDF-GHJK/)
})
