import type { VersionStatus } from '../api';

const LABEL: Record<VersionStatus, string> = {
  queued: 'Queued',
  extracting: 'Extracting…',
  extracted: 'Extracted',
  failed: 'Failed',
  superseded: 'Superseded',
};

export function StatusPill({ status }: { status: VersionStatus | null }) {
  if (!status) return null;
  return (
    <span className={`pill pill-${status}`}>
      {(status === 'queued' || status === 'extracting') && <span className="spinner" aria-hidden />}
      {LABEL[status]}
    </span>
  );
}
