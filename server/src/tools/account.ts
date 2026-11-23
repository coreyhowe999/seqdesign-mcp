/**
 * Account state.
 *
 * Deliberately NOT exposed: anything under /v1/keys. A read of that endpoint
 * succeeds without any key-management scope, so if the write paths are equally
 * ungated a leaked key could mint itself an uncapped replacement. The MCP is
 * not going to be the thing that makes that convenient.
 */
import { call } from '../lib/upstream.ts';
import { type ToolDef, obj } from '../lib/tool.ts';

const usd = (cents: unknown) => (typeof cents === 'number' ? Math.round(cents) / 100 : null);

export const accountTools: ToolDef[] = [
  {
    name: 'get_credits',
    title: 'Credits and limits',
    description:
      'Balance and the spend caps on the key being used. The caps bind even on an unlimited-credit account, so a run can be refused for exceeding the per-run ceiling while the balance says unlimited.',
    inputSchema: obj({}),
    readOnly: true,
    idempotent: true,
    handler: async (_args, auth) => {
      const d = await call('/credits', auth);
      const limits = (d.key_limits ?? {}) as Record<string, unknown>;
      return {
        summary: {
          balance_usd: d.balance_usd ?? usd(d.balance_cents),
          unlimited: d.is_unlimited === true,
          provisioned: d.provisioned,
          key_limits: {
            max_run_usd: usd(limits.max_run_cost_cents),
            daily_cap_usd: usd(limits.daily_spend_cap_cents),
            spent_last_24h_usd: usd(limits.spent_last_24h_cents),
            remaining_today_usd: usd(limits.remaining_today_cents),
          },
          note:
            d.is_unlimited === true
              ? 'Unlimited credit, but the per-run and daily caps on this key still apply.'
              : undefined,
        },
      };
    },
  },
];
