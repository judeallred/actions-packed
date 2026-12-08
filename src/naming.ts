/** Artifact and label naming shared by the plan and run actions. */

export const ARTIFACT_PREFIX = 'actions-packed-timings';

function sanitize(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.length > 0 ? cleaned : 'default';
}

/** Name of the artifact one job uploads. Unique per pool, group, and attempt within a run. */
export function timingArtifactName(pool: string, group: string, attempt: string): string {
  return `${ARTIFACT_PREFIX}-${sanitize(pool)}-${sanitize(group)}-${sanitize(attempt)}`;
}

/** Prefix that matches every artifact of a pool, used to find history. */
export function timingArtifactPoolPrefix(pool: string): string {
  return `${ARTIFACT_PREFIX}-${sanitize(pool)}-`;
}

/** A readable label for a group, short enough for a job name. */
export function groupLabel(units: readonly string[], maxLength = 90): string {
  const full = units.join(' + ');
  if (full.length <= maxLength) {
    return full;
  }
  const shown: string[] = [];
  for (const unit of units) {
    const remaining = units.length - shown.length - 1;
    const candidate = [...shown, unit].join(' + ');
    if (candidate.length + ` + ${remaining} more`.length > maxLength) {
      break;
    }
    shown.push(unit);
  }
  const hidden = units.length - shown.length;
  return shown.length === 0 ? `${units.length} units` : `${shown.join(' + ')} + ${hidden} more`;
}
