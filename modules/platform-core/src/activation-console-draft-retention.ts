export interface ActivationDraft {
  readonly moduleId: string;
  readonly target: string;
  readonly evidence: string;
  readonly approvals: string;
}

export interface ActivationDraftRetentionInput {
  readonly drafts: readonly ActivationDraft[];
  readonly submittedModuleId: string | null;
  readonly nextModuleIds: readonly string[];
}

export type ActivationDraftRetention =
  | {
      readonly status: 'retained';
      readonly drafts: readonly ActivationDraft[];
      readonly submittedModuleId: null;
      readonly requiresRefresh: false;
    }
  | {
      readonly status: 'refused';
      readonly code: 'invalid-draft';
    };

const refused = { status: 'refused', code: 'invalid-draft' } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBlank(value: string): boolean {
  return value.trim().length === 0;
}

function readDraft(value: unknown): ActivationDraft | undefined {
  if (!isRecord(value)) return undefined;
  const moduleId = value['moduleId'];
  const target = value['target'];
  const evidence = value['evidence'];
  const approvals = value['approvals'];
  if (
    typeof moduleId !== 'string' ||
    typeof target !== 'string' ||
    typeof evidence !== 'string' ||
    typeof approvals !== 'string' ||
    isBlank(moduleId)
  ) {
    return undefined;
  }
  return { moduleId, target, evidence, approvals };
}

/** Keep unsent drafts after one successful snapshot load. This does not load or submit. */
export function retainActivationDrafts(input: unknown): ActivationDraftRetention {
  if (
    !isRecord(input) ||
    !Array.isArray(input['drafts']) ||
    !Array.isArray(input['nextModuleIds'])
  ) {
    return refused;
  }
  const submitted = input['submittedModuleId'];
  if (submitted !== null && (typeof submitted !== 'string' || isBlank(submitted))) {
    return refused;
  }
  const drafts: ActivationDraft[] = [];
  const seen = new Set<string>();
  for (const row of input['drafts']) {
    const draft = readDraft(row);
    if (draft === undefined || seen.has(draft.moduleId)) return refused;
    seen.add(draft.moduleId);
    drafts.push(draft);
  }
  const nextModuleIds = new Set<string>();
  for (const moduleId of input['nextModuleIds']) {
    if (typeof moduleId !== 'string') return refused;
    nextModuleIds.add(moduleId);
  }
  const kept = drafts
    .filter((draft) => draft.moduleId !== submitted && nextModuleIds.has(draft.moduleId))
    .map((draft) => ({
      moduleId: draft.moduleId,
      target: draft.target,
      evidence: draft.evidence,
      approvals: draft.approvals,
    }));
  return { status: 'retained', drafts: kept, submittedModuleId: null, requiresRefresh: false };
}
