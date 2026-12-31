
import type { Json, Port, ValueSchema } from './model.ts';

const kinds = {
  text: { category: 'scalar', schema: { type: 'string' } },
  number: { category: 'scalar', schema: { type: 'number' } },
  boolean: { category: 'scalar', schema: { type: 'boolean' } },
  null: { category: 'scalar', schema: { type: 'null' } },
  record: { category: 'record', schema: { type: 'object' } },
  list: { category: 'list', schema: { type: 'array' } },
  artifact: { category: 'artifact', schema: { type: 'object' } },
} as const satisfies Record<string, Pick<Port, 'category' | 'schema'>>;

export type FieldMapping = { id: string; label: string; pointer: string; kind: keyof typeof kinds };
export const fieldKinds = Object.keys(kinds) as Array<FieldMapping['kind']>;
export const fieldMappingsSchema: ValueSchema = {
  type: 'array', minItems: 1, maxItems: 12, items: {
    type: 'object', required: ['id', 'label', 'pointer', 'kind'], additionalProperties: false, properties: {
      id: { type: 'string', minLength: 1, maxLength: 100 }, label: { type: 'string', minLength: 1, maxLength: 80 },
      pointer: { type: 'string', maxLength: 300 }, kind: { type: 'string', enum: fieldKinds },
    },
  },
};

export function validPointer(pointer: string): boolean {
  return (pointer === '' || pointer.startsWith('/')) && !/~(?:[^01]|$)/.test(pointer);
}

export function fieldMappings(value: Json | undefined): FieldMapping[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 12) return;
  const ids = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const { id, label, pointer, kind } = item;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id) ||
        ['constructor', 'prototype'].includes(id) || ids.has(id) ||
        typeof label !== 'string' || !label.trim() || label.length > 80 ||
        typeof pointer !== 'string' || pointer.length > 300 || !validPointer(pointer) ||
        typeof kind !== 'string' || !Object.hasOwn(kinds, kind)) return;
    ids.add(id);
  }
  return value as FieldMapping[];
}

export function mappedPort({ id, label, kind }: FieldMapping): Port {
  const role = kinds[kind];
  return { id, label, ...role, ...(kind === 'record' ? { semanticId: 'record.object' } : {}) };
}

export function pointerValue(value: Json | undefined, pointer: string): Json | undefined {
  if (!validPointer(pointer)) return;
  if (!pointer) return value;
  let current = value;
  for (const segment of pointer.slice(1).split('/')) {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (current === null || typeof current !== 'object' ||
        (Array.isArray(current) && !/^(0|[1-9][0-9]*)$/.test(key)) || !Object.hasOwn(current, key)) return;
    current = Array.isArray(current) ? current[Number(key)] : current[key];
  }
  return current;
}

export function literalPointer(key: string) {
  return '/' + key.replace(/~/g, '~0').replace(/\//g, '~1');
}
