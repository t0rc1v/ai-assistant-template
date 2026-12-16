/** The Clerk user plan that unlocks the Telegram agent. */
export const TELEGRAM_PRO_PLAN_SLUG = 'pro'

/** Reply for a linked user whose active Clerk plan is not Pro. */
export const buildTelegramUpgradeMessage = (billingUrl: string): string =>
  [
    'Your account is connected, but this assistant requires the Pro plan ($9/month).',
    '',
    `Upgrade in your account billing settings: ${billingUrl}`,
  ].join('\n')
