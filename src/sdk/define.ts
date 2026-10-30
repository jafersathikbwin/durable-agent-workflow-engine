import type { ActivityOptions } from '../types.js';
import type { ActivityFn } from '../worker.js';
import type { WorkflowContext, WorkflowFn } from '../workflow.js';

/** A workflow with typed input and output, shared by workers and clients. */
export interface WorkflowDef<I, O> {
  name: string;
  fn: (ctx: WorkflowContext, input: I) => Promise<O>;
}

export function defineWorkflow<I, O>(
  name: string,
  fn: (ctx: WorkflowContext, input: I) => Promise<O>,
): WorkflowDef<I, O> {
  return { name, fn };
}

export function registry(...defs: Array<WorkflowDef<any, any>>): Record<string, WorkflowFn> {
  return Object.fromEntries(defs.map((d) => [d.name, d.fn as WorkflowFn]));
}

type Typed<A extends Record<string, ActivityFn>> = {
  [K in keyof A]: (input: Parameters<A[K]>[0]) => ReturnType<A[K]>;
};

/** Call activities from workflow code with their real input and result types. */
export function proxyActivities<A extends Record<string, ActivityFn>>(
  ctx: WorkflowContext,
  options: ActivityOptions = {},
): Typed<A> {
  return new Proxy({} as Typed<A>, {
    get: (_t, name: string) => (input: unknown) => ctx.activity(name, input, options),
  });
}
