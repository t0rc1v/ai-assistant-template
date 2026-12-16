import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { methodNotAllowed } from 'hono/method-not-allowed'
import { api } from './routes/api.js'
import { telegramWebhookRoutes } from './routes/telegram.js'

const app = new Hono()

app.use(
  methodNotAllowed({
    app,
    onMethodNotAllowed: (c, methods) =>
      c.json(
        {
          error: 'Method Not Allowed',
          method: c.req.method,
          path: c.req.path,
          allow: methods,
        },
        405,
        { Allow: methods.join(', ') }
      ),
  })
)

app.get('/', (c) => {
  return c.json({
    service: 'ai-assistant-template',
    status: 'ok',
    version: '0.1.0',
    endpoints: {
      health: '/api/health',
      models: '/api/models',
      conversations: '/api/conversations',
      telegramWebhook: '/telegram/webhook',
    },
  })
})

app.route('/api', api)
app.route('/telegram', telegramWebhookRoutes)

app.notFound((c) => {
  return c.json({ error: 'Not Found', method: c.req.method, path: c.req.path }, 404)
})

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    return c.json({ error: err.message }, err.status)
  }

  console.error(err)
  return c.json({ error: 'Internal Server Error' }, 500)
})

export default app
