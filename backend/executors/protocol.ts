
import type { Activation, Attempt, Capability, Usage, Values } from '../../contracts/model.ts';

export type ExecutionContext = {
  activation: Activation;
  config: Values;
  inputs: Values;
  bypassCache?: boolean;
};
export type ExecutionResult = { outputs: Values; usage: Usage; commit?: () => void };
export type ExecutorEvent = { type: 'progress'; message: string };
export interface Executor<Prepared = ExecutionContext, Handle = Prepared> {
  prepare(context: ExecutionContext): Prepared | Promise<Prepared>;
  start(prepared: Prepared, attempt: Attempt): Handle | Promise<Handle>;
  events(handle: Handle): AsyncIterable<ExecutorEvent>;
  finish(handle: Handle): ExecutionResult | Promise<ExecutionResult>;
  cancel(handle: Handle): Promise<'unsupported' | 'requested'>;
  reconcile(attempt: Attempt): Promise<'unknown' | 'finished' | 'interrupted' | ExecutionResult>;
}
export interface ExecutionProvider {
  capabilities: Capability[];
  resolve(operation: string, revisionId: string): Executor | undefined;
  scheduling?(operation: string, revisionId: string): { resources: string[]; idempotent: boolean };
}
