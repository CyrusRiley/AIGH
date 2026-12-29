
import type { ValidateFunction } from 'ajv';
import type { Issue } from '../contracts/model.ts';

export class WorkbenchError extends Error {
  status: number;
  issue: Issue;
  issues?: Issue[];

  constructor(code: string, path: string, message: string, status = 422, issues?: Issue[]) {
    super(message);
    this.status = status;
    this.issue = { code, path, message };
    this.issues = issues;
  }
}

export function ensure<T>(validate: ValidateFunction<T>, value: unknown, path = ''): asserts value is T {
  if (validate(value)) return;
  const issues = (validate.errors ?? []).map((e) => ({
    code: 'SCHEMA_INVALID', path: path + e.instancePath, message: e.message ?? '结构无效',
  }));
  throw new WorkbenchError('SCHEMA_INVALID', issues[0]?.path ?? path, '结构校验失败', 422, issues);
}

export function fail(code: string, path: string, message: string): never {
  throw new WorkbenchError(code, path, message);
}

export function issueOf(error: unknown): Issue {
  return error instanceof WorkbenchError ? error.issue :
    { code: 'EXECUTION_FAILED', path: '', message: '本地执行失败，请查看服务日志。' };
}
