const HOUR_MS = 60 * 60 * 1000;
export const WATERMARK_OVERLAP_MS = 10 * 60 * 1000;
// GitHub search accepts long qualifier lists; stay well under its limits
export const MAX_QUERY_LENGTH = 900;

/**
 * Resolve the updated-since cutoff: the last successful run's watermark (minus a 10-minute
 * overlap) when valid, otherwise the fallback window.
 * @param {string|null} watermark - ISO timestamp from the last successful run
 * @param {number} fallbackHours - Window used when there's no watermark
 * @param {Date} [now]
 * @returns {string} ISO timestamp
 */
export function resolveSince(watermark, fallbackHours = 2, now = new Date()) {
  const mark = watermark ? Date.parse(watermark) : NaN;
  if (!Number.isNaN(mark) && mark <= now.getTime()) {
    // Overlap the last run a little, since the search index can lag behind recent updates
    return new Date(mark - WATERMARK_OVERLAP_MS).toISOString();
  }
  return new Date(now.getTime() - (fallbackHours || 2) * HOUR_MS).toISOString();
}

/**
 * Split repo qualifiers into as few groups as fit in one query each.
 * @param {Array<string>} qualifiers - e.g. ['repo:bcgov/actions', ...]
 * @param {number} reserved - Length taken by the rest of the query
 * @param {number} maxLength
 * @returns {Array<Array<string>>}
 */
export function chunkQualifiers(qualifiers, reserved, maxLength = MAX_QUERY_LENGTH) {
  const chunks = [];
  let current = [];
  let length = reserved;
  for (const q of qualifiers) {
    if (current.length > 0 && length + q.length + 1 > maxLength) {
      chunks.push(current);
      current = [];
      length = reserved;
    }
    current.push(q);
    length += q.length + 1;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Build the search queries for a sync run.
 * Only open items and PRs closed without merging are searched: GitHub's built-in project
 * workflows move closed and merged items to Done, and a PR closed without merging is the
 * one closed-item rule the sync handles (its linked issue goes back to Next).
 * @param {object} options
 * @param {string} options.org - Default organization for unqualified repos
 * @param {Array<string>} options.repos - Monitored repositories
 * @param {Array<string>} options.monitoredUsers
 * @param {string|null} options.since - ISO cutoff, or null for no updated-since filter (backfill all)
 * @param {boolean} [options.openOnly] - Backfill runs: open items only, no closed-unmerged PR queries
 * @param {number} [options.maxLength]
 * @returns {{ repoQueries: Array<string>, userQueries: Array<string> }}
 */
export function buildSearchQueries({
  org,
  repos,
  monitoredUsers,
  since,
  openOnly = false,
  maxLength = MAX_QUERY_LENGTH,
}) {
  const window = since
    ? `archived:false updated:>=${since} sort:updated-desc`
    : 'archived:false sort:updated-desc';
  const openSuffix = `is:open ${window}`;
  const closedPrSuffix = `is:pr is:closed is:unmerged ${window}`;

  const qualifiers = (repos || []).map(
    (repo) => `repo:${repo.includes('/') ? repo : `${org}/${repo}`}`
  );
  const reserved = Math.max(openSuffix.length, closedPrSuffix.length);
  const repoQueries = [];
  for (const chunk of chunkQualifiers(qualifiers, reserved, maxLength)) {
    const repoPart = chunk.join(' ');
    repoQueries.push(`${repoPart} ${openSuffix}`);
    if (!openOnly) repoQueries.push(`${repoPart} ${closedPrSuffix}`);
  }

  const userQueries = (monitoredUsers || [])
    .flatMap((user) => [
      `author:${user} is:pr ${openSuffix}`,
      `author:${user} ${closedPrSuffix}`,
      `assignee:${user} ${openSuffix}`,
      `assignee:${user} ${closedPrSuffix}`,
      `review-requested:${user} is:pr ${openSuffix}`,
    ])
    .filter((q) => !(openOnly && q.includes('is:closed')));
  return { repoQueries, userQueries };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Slice `[since, until]` into contiguous date windows of at most `chunkDays` days so
 * historical backfills stay under GitHub Search's 1,000-result cap per query.
 * @param {string|null} since - ISO start timestamp, or null for unbounded
 * @param {Date|string} [until] - End timestamp (defaults to now)
 * @param {number} [chunkDays]
 * @returns {Array<{ since: string|null, until: string|null }>}
 */
export function sliceDateWindows(since, until = new Date(), chunkDays = 30) {
  if (!since) return [{ since: null, until: null }];
  const startMs = Date.parse(since);
  const endMs = until instanceof Date ? until.getTime() : Date.parse(until);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || startMs >= endMs) {
    return [{ since, until: null }];
  }
  const stepMs = chunkDays * DAY_MS;
  if (endMs - startMs <= stepMs) {
    return [{ since, until: null }];
  }
  const windows = [];
  for (let cursor = startMs; cursor < endMs; cursor += stepMs) {
    const next = Math.min(cursor + stepMs, endMs);
    windows.push({
      since: new Date(cursor).toISOString(),
      until: next < endMs ? new Date(next).toISOString() : null,
    });
  }
  return windows;
}

/**
 * Build search queries for merged PRs and closed issues within `[since, until]`.
 * Closed-unmerged PRs are intentionally excluded (handled by `buildSearchQueries`).
 * @param {object} options
 * @param {string} options.org - Default organization for unqualified repos
 * @param {Array<string>} options.repos - Monitored repositories
 * @param {Array<string>} options.monitoredUsers
 * @param {string|null} options.since - ISO lower bound, or null for unbounded
 * @param {string|null} [options.until] - ISO upper bound, or null for open-ended
 * @param {number} [options.maxLength]
 * @returns {{ repoQueries: Array<string>, userQueries: Array<string> }}
 */
export function buildClosedMergedQueries({
  org,
  repos,
  monitoredUsers,
  since,
  until = null,
  maxLength = MAX_QUERY_LENGTH,
}) {
  const dateQualifier = (field) => {
    if (since && until) return `${field}:${since}..${until}`;
    if (since) return `${field}:>=${since}`;
    if (until) return `${field}:<=${until}`;
    return '';
  };

  const mergedPrSuffix = [
    'is:pr is:merged archived:false',
    dateQualifier('merged'),
    'sort:updated-desc',
  ]
    .filter(Boolean)
    .join(' ');
  const closedIssueSuffix = [
    'is:issue is:closed archived:false',
    dateQualifier('closed'),
    'sort:updated-desc',
  ]
    .filter(Boolean)
    .join(' ');

  const qualifiers = (repos || []).map(
    (repo) => `repo:${repo.includes('/') ? repo : `${org}/${repo}`}`
  );
  const reserved = Math.max(mergedPrSuffix.length, closedIssueSuffix.length);
  const repoQueries = [];
  for (const chunk of chunkQualifiers(qualifiers, reserved, maxLength)) {
    const repoPart = chunk.join(' ');
    repoQueries.push(`${repoPart} ${mergedPrSuffix}`);
    repoQueries.push(`${repoPart} ${closedIssueSuffix}`);
  }

  const userQueries = (monitoredUsers || []).flatMap((user) => [
    `author:${user} ${mergedPrSuffix}`,
    `assignee:${user} ${mergedPrSuffix}`,
    `assignee:${user} ${closedIssueSuffix}`,
    `review-requested:${user} ${mergedPrSuffix}`,
  ]);
  return { repoQueries, userQueries };
}
