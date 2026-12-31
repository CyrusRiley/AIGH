
import { randomUUID } from 'node:crypto';
import type { ComponentEntry, IdentityTemplate, Library, Ref } from '../../contracts/model.ts';
import { validators } from '../../contracts/schemas.ts';
import { ensure, fail } from '../errors.ts';
import { interchangeable, validateComponent } from '../graph/components.ts';
import { validateValue } from '../graph/compile.ts';
import { createRegistry } from '../graph/registry.ts';
import type { RegisteredSpec } from '../graph/registry.ts';
import type { Ledger } from './ledger.ts';

const decode = <T>(row: { document?: unknown }): T => JSON.parse(String(row.document)) as T;

export class LibraryStore {
  private ledger: Ledger;

  private readonly registered?: RegisteredSpec;
  constructor(ledger: Ledger, registered?: RegisteredSpec) { this.ledger = ledger; this.registered = registered; }

  list(): Library {
    return {
      components: this.ledger.db.prepare('SELECT document FROM component_revisions ORDER BY rowid DESC').all().map(decode<ComponentEntry>),
      identities: this.ledger.db.prepare('SELECT document FROM identity_revisions ORDER BY rowid DESC').all().map(decode<IdentityTemplate>),
    };
  }

  resolve(ref: Ref): ComponentEntry | undefined {
    const row = this.ledger.db.prepare('SELECT document FROM component_revisions WHERE component_id=? AND revision_id=?')
      .get(ref.id, ref.revisionId);
    return row && decode<ComponentEntry>(row);
  }

  identity(ref: Ref): IdentityTemplate | undefined {
    const row = this.ledger.db.prepare('SELECT document FROM identity_revisions WHERE template_id=? AND revision_id=?')
      .get(ref.id, ref.revisionId);
    return row && decode<IdentityTemplate>(row);
  }

  publish(body: unknown): ComponentEntry {
    const { definition, revision: draft, layout } = (body ?? {}) as Partial<ComponentEntry>;
    ensure(validators.componentDefinition, definition, '/definition');
    ensure(validators.componentRevision, draft, '/revision');
    ensure(validators.layout, layout, '/layout');
    const entry: ComponentEntry = {
      definition, layout, revision: { ...draft, revisionId: randomUUID(), validationStatus: 'published' },
    };
    if (entry.revision.permissionsCeiling.length) fail('PERMISSIONS', '/revision/permissionsCeiling', '本地模拟阶段的组件权限上限为空');
    const previous = this.ledger.db.prepare('SELECT document FROM component_revisions WHERE component_id=? LIMIT 1').get(definition.componentId);
    if (previous && decode<ComponentEntry>(previous).definition.kind !== definition.kind) {
      fail('COMPONENT_KIND', '/definition/kind', '已有组件的类别固定，请为新类别使用新组件身份');
    }
    const ref = { id: definition.componentId, revisionId: entry.revision.revisionId };
    const candidates = {
      resolve: (candidate: Ref) => candidate.id === ref.id && candidate.revisionId === ref.revisionId ? entry : this.resolve(candidate),
      identity: (candidate: Ref) => this.identity(candidate),
    };
    validateComponent(ref, candidates, createRegistry(undefined, candidates, this.registered));
    this.ledger.db.prepare('INSERT INTO component_revisions VALUES(?, ?, ?)')
      .run(ref.id, ref.revisionId, JSON.stringify(entry));
    return entry;
  }

  saveIdentity(body: unknown): IdentityTemplate {
    ensure(validators.identityTemplate, body, '/identity');
    const blank = { id: 'template', label: 'Agent', kind: 'agent', config: {},
      implementation: { type: 'primitive', operation: 'mock-agent', revisionId: 'v1' } } as const;
    const builtIn = createRegistry().resolve(blank, '/identity/contract');
    if (body.permissions.length || body.contract.permissionsCeiling.length || !interchangeable(builtIn, body.contract)) {
      fail('IDENTITY_CONTRACT', '/identity/contract', '模拟 Agent 身份必须匹配基础接口及空权限');
    }
    for (const [key, value] of Object.entries(body.defaults)) {
      const field = builtIn.configFields.find(({ id }) => id === key);
      if (!field) fail('UNKNOWN_CONFIG', '/identity/defaults/' + key, '参数未登记');
      validateValue(field.schema, value, '/identity/defaults/' + key);
    }
    const item = { ...body, revisionId: randomUUID() };
    this.ledger.db.prepare('INSERT INTO identity_revisions VALUES(?, ?, ?)')
      .run(item.templateId, item.revisionId, JSON.stringify(item));
    return item;
  }
}
