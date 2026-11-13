import { z } from 'zod';
import { defineWorkflow } from '../sdk/define.js';
import type { ActivityFn } from '../worker.js';
import { budgetedLlm, llmActivity, type Budget } from './agent.js';
import type { LlmProvider, Message, ToolSpec } from './provider.js';

export interface TicketInput {
  ticketId: string;
  customerEmail: string;
  text: string;
  budget?: Partial<Budget>;
  approvalTimeoutMs?: number;
}

export interface Approval {
  approved: boolean;
  by: string;
  comment?: string;
}

export interface TicketResult {
  status: 'sent' | 'rejected' | 'expired';
  category: string;
  draft: string;
}

const DEFAULT_BUDGET: Budget = {
  maxTokens: 20_000,
  maxCostUsd: 0.5,
  usdPerMillionInput: 3,
  usdPerMillionOutput: 15,
};

const TOOLS: ToolSpec[] = [
  {
    name: 'lookupOrder',
    description: 'Get the status of an order by its id.',
    inputSchema: {
      type: 'object',
      properties: { orderId: { type: 'string' } },
      required: ['orderId'],
    },
  },
];

const MAX_TURNS = 5;

const orderLookup = z.object({ orderId: z.string().min(1).max(100) });

export const supportTicketAgent = defineWorkflow<TicketInput, TicketResult>(
  'support-ticket-agent',
  async (ctx, input) => {
    const llm = budgetedLlm(ctx, { ...DEFAULT_BUDGET, ...input.budget });
    let stage = 'classifying';
    let pending: { draft: string; category: string } | null = null;
    ctx.setQuery('stage', () => stage);
    ctx.setQuery('pendingApproval', () => pending);

    // Register the undo first: a claim that fails halfway is still released.
    ctx.addCompensation(() => ctx.activity('releaseTicket', { ticketId: input.ticketId }));
    await ctx.activity('claimTicket', { ticketId: input.ticketId });

    const messages: Message[] = [{ role: 'user', content: input.text }];
    const category = (
      await llm.call({
        system: 'Classify the support ticket. Reply with one word: billing or general.',
        messages,
        maxTokens: 1000,
      })
    ).text.trim();

    stage = 'drafting';
    let draft = '';
    for (let turn = 0; !draft; turn++) {
      if (turn >= MAX_TURNS) throw new Error('agent did not finish a draft');
      const res = await llm.call({
        system: `Draft a short, polite reply to this ${category} ticket. Use tools for facts.`,
        messages: [...messages],
        tools: TOOLS,
        maxTokens: 2000,
      });
      if (!res.toolCalls.length) {
        draft = res.text;
        break;
      }
      messages.push({ role: 'assistant', text: res.text, toolCalls: res.toolCalls, raw: res.raw });
      const results = [];
      for (const tool of res.toolCalls) {
        // Only run tools on the allow list, whatever the model asks for.
        const known = TOOLS.some((t) => t.name === tool.name);
        const output = known ? await ctx.activity(tool.name, tool.input) : 'unknown tool';
        results.push({ id: tool.id, content: JSON.stringify(output) });
      }
      messages.push({ role: 'tool', results });
    }

    stage = 'awaiting approval';
    pending = { draft, category };
    const decision = await ctx.waitSignal<Approval>(
      'approval',
      input.approvalTimeoutMs ?? 24 * 60 * 60 * 1000,
    );
    pending = null;

    if (!decision?.approved) {
      await ctx.activity('releaseTicket', { ticketId: input.ticketId });
      stage = decision ? 'rejected' : 'expired';
      return { status: decision ? 'rejected' : 'expired', category, draft };
    }

    stage = 'sending';
    await ctx.activity('sendReply', { to: input.customerEmail, body: draft });
    stage = 'sent';
    return { status: 'sent', category, draft };
  },
);

/** Demo activities. Replace the bodies with real help-desk and email calls. */
export function supportActivities(provider: LlmProvider) {
  const claimed = new Set<string>();
  const outbox = new Map<string, { to: string; body: string }>();
  const activities: Record<string, ActivityFn> = {
    llm: llmActivity(provider),
    claimTicket: async ({ ticketId }) => void claimed.add(ticketId),
    releaseTicket: async ({ ticketId }) => void claimed.delete(ticketId),
    lookupOrder: async (input) => {
      const { orderId } = orderLookup.parse(input);
      return { orderId, status: 'shipped' };
    },
    // De-duplicated by idempotency key, as a real mail API should be.
    sendReply: async (mail, ctx) => {
      outbox.set(ctx.idempotencyKey, mail);
      return { messageId: ctx.idempotencyKey };
    },
  };
  return { activities, claimed, outbox };
}
