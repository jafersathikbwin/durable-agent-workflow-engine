export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: any;
}

export type Message =
  | { role: 'user'; content: string }
  | { role: 'assistant'; text: string; toolCalls: ToolCall[]; raw?: unknown }
  | { role: 'tool'; results: Array<{ id: string; content: string }> };

export interface LlmRequest {
  system: string;
  messages: Message[];
  tools?: ToolSpec[];
  maxTokens: number;
}

export interface LlmResponse {
  text: string;
  toolCalls: ToolCall[];
  inputTokens: number;
  outputTokens: number;
  /** Provider-specific content that must be sent back unchanged on the next turn. */
  raw?: unknown;
}

export interface LlmProvider {
  complete(request: LlmRequest, signal?: AbortSignal): Promise<LlmResponse>;
}

/** Deterministic offline stand-in. Token counts are a rough 4 characters each. */
export class MockProvider implements LlmProvider {
  async complete(req: LlmRequest): Promise<LlmResponse> {
    const first = req.messages[0];
    const ticket = first?.role === 'user' ? first.content : '';
    const done = req.messages.flatMap((m) => (m.role === 'tool' ? m.results : []));
    let text = '';
    let toolCalls: ToolCall[] = [];

    if (req.system.startsWith('Classify')) {
      text = /refund|charged|invoice/i.test(ticket) ? 'billing' : 'general';
    } else if (req.tools?.length && done.length === 0) {
      const orderId = /ORD-\d+/.exec(ticket)?.[0] ?? 'ORD-0';
      toolCalls = [{ id: 'call_1', name: 'lookupOrder', input: { orderId } }];
    } else {
      text = `Hello, thanks for contacting us. We checked your account: ${done.at(-1)?.content ?? 'no details'}.`;
    }
    const size = (v: unknown) => Math.ceil(JSON.stringify(v).length / 4);
    return {
      text,
      toolCalls,
      inputTokens: size([req.system, req.messages]),
      outputTokens: size([text, toolCalls]),
    };
  }
}

export class AnthropicProvider implements LlmProvider {
  constructor(
    private apiKey: string,
    private model = 'claude-sonnet-5-5',
  ) {}

  async complete(req: LlmRequest, signal?: AbortSignal): Promise<LlmResponse> {
    const messages = req.messages.map((m) => {
      if (m.role === 'user') return { role: 'user', content: m.content };
      if (m.role === 'assistant') return { role: 'assistant', content: m.raw };
      return {
        role: 'user',
        content: m.results.map((r) => ({
          type: 'tool_result',
          tool_use_id: r.id,
          content: r.content,
        })),
      };
    });
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
      headers: {
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages,
        tools: req.tools?.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
        })),
      }),
    });
    if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${await res.text()}`);
    const body = (await res.json()) as {
      content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
      usage: { input_tokens: number; output_tokens: number };
    };
    return {
      text: body.content.map((b) => (b.type === 'text' ? b.text : '')).join(''),
      toolCalls: body.content
        .filter((b) => b.type === 'tool_use')
        .map((b) => ({ id: b.id!, name: b.name!, input: b.input })),
      inputTokens: body.usage.input_tokens,
      outputTokens: body.usage.output_tokens,
      raw: body.content,
    };
  }
}

export function providerFromEnv(env: NodeJS.ProcessEnv = process.env): LlmProvider {
  return env.ANTHROPIC_API_KEY
    ? new AnthropicProvider(env.ANTHROPIC_API_KEY, env.ANTHROPIC_MODEL || undefined)
    : new MockProvider();
}
