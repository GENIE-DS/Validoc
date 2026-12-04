export type VersionStatus = 'queued' | 'extracting' | 'extracted' | 'failed' | 'superseded';
export type ValueState = 'pending' | 'approved' | 'corrected' | 'carried_over' | 'missing_context';

export interface Progress {
  pending: number;
  approved: number;
  corrected: number;
  carried_over: number;
  gaps: number;
  missing_context?: number;
  total: number;
}

export interface DocSummary {
  id: string;
  type: string;
  title: string;
  possible_duplicate_of: string | null;
  latest_version: number | null;
  latest_status: VersionStatus | null;
  latest_error: string | null;
  reviewable_version: number | null;
  progress: Progress;
}

export interface Review {
  id: number;
  action: 'approve' | 'correct';
  corrected_value: string | null;
  note: string | null;
  created_at: string;
  carried_from_version: number | null;
}

export interface Value {
  id: number;
  field: string;
  field_type: string;
  state: ValueState;
  is_gap: boolean;
  gap_reason: string | null;
  missing_context_reason: string | null;
  value: string | null;
  raw_value: string | null;
  effective_value: string | null;
  evidence: string | null;
  evidence_start: number | null;
  evidence_end: number | null;
  change_kind: 'new' | 'unchanged' | 'changed';
  current_review_id: number | null;
  review: Review | null;
  previous: null | {
    version_no: number;
    value: string | null;
    is_gap: boolean;
    gap_reason: string | null;
    review_action: 'approve' | 'correct' | null;
    review_value: string | null;
    review_note: string | null;
  };
}

export interface VersionInfo {
  id: number;
  version_no: number;
  status: VersionStatus;
  error: string | null;
  created_at: string;
  run_id: number | null;
  source: 'llm' | 'text_cache' | null;
  attempts: number | null;
}

export interface DocDetail {
  id: string;
  type: string;
  title: string;
  possible_duplicate_of: string | null;
  current_version: number | null;
  status: VersionStatus | null;
  reviewable_version: number | null;
  versions: VersionInfo[];
  selected: null | {
    version_no: number;
    version_id: number;
    status: VersionStatus;
    read_only: boolean;
    text: string | null;
    values: Value[];
    progress: Progress;
  };
}

export interface UploadResult {
  duplicate: boolean;
  document_id: string;
  version_no: number;
  status: string;
  superseded_version_no?: number | null;
  note?: string;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new ApiError(0, 'Server unreachable — check your connection and retry.');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`);
  return body as T;
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export const api = {
  meta: () => call<{ doc_types: string[]; llm_provider: string }>('/meta'),
  // GETs revalidate with ETags (server sends no-cache + ETag), so polling is ~free when nothing changed.
  list: () => call<DocSummary[]>('/documents'),
  get: (id: string, version?: number) =>
    call<DocDetail>(`/documents/${encodeURIComponent(id)}${version ? `?version=${version}` : ''}`),
  upload: (file: File, type: string, title: string) => {
    const fd = new FormData();
    fd.append('type', type);
    if (title) fd.append('title', title);
    fd.append('file', file);
    return call<UploadResult>('/documents', { method: 'POST', body: fd });
  },
  uploadVersion: (id: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return call<UploadResult>(`/documents/${encodeURIComponent(id)}/versions`, { method: 'POST', body: fd });
  },
  retry: (id: string) => call(`/documents/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
  review: (valueId: number, body: { action: 'approve' | 'correct'; value?: string; note?: string; expected_review_id: number | null }) =>
    call<{ state: string }>(`/values/${valueId}/review`, json(body)),
  approveAll: (versionId: number, values: Array<{ id: number; expected_review_id: number | null }>) =>
    call<{ approved: number; skipped: number }>(`/versions/${versionId}/approve-all`, json({ values })),
};

export const isActive = (s: VersionStatus | null | undefined) => s === 'queued' || s === 'extracting';

export const FIELD_LABEL = (f: string) => f.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
