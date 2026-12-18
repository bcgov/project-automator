import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { loadBoardRules } from '../src/config/board-rules.js';
import {
  buildBoardSprintQuery,
  findSprintForDate,
  reconcileBoardSprints,
  sprintAction,
  sprintSweepColumns,
} from '../src/utils/sprint.js';

const { sprints } = loadBoardRules();

test('a Done item synced after a rollover keeps its old sprint', () => {
  assert.strictEqual(sprintAction('Done', { id: 'sprint-90' }, 'sprint-91', sprints), null);
});

test('a Done item with no sprint gets the current one', () => {
  assert.strictEqual(sprintAction('Done', null, 'sprint-91', sprints), 'assign');
});

test('Active, Next, and Waiting move to the current sprint after a rollover', () => {
  for (const col of ['Active', 'Next', 'Waiting']) {
    assert.strictEqual(sprintAction(col, { id: 'sprint-90' }, 'sprint-91', sprints), 'assign', col);
    assert.strictEqual(sprintAction(col, null, 'sprint-91', sprints), 'assign', col);
    assert.strictEqual(sprintAction(col, { id: 'sprint-91' }, 'sprint-91', sprints), null, col);
  }
});

test('New, Parked, and Backlog do not get assigned a sprint', () => {
  for (const col of ['New', 'Parked', 'Backlog']) {
    assert.strictEqual(sprintAction(col, null, 'sprint-91', sprints), null, col);
    assert.strictEqual(sprintAction(col, { id: 'sprint-90' }, 'sprint-91', sprints), null, col);
  }
});

test('buildBoardSprintQuery builds quoted server-side status queries', () => {
  assert.strictEqual(
    buildBoardSprintQuery('Status', sprints.assign_current),
    'status:"Active","Next","Waiting"'
  );
  assert.strictEqual(
    buildBoardSprintQuery('Board Status', ['In Progress', 'Ready']),
    'field."Board Status":"In Progress","Ready"'
  );
  assert.strictEqual(buildBoardSprintQuery('Status', []), null);
});

test('reconcileBoardSprints updates stale/unset items and skips current, archived, and already-updated items', async () => {
  const updated = [];
  const logs = [];
  const items = [
    {
      projectItemId: 'item-stale-active',
      column: 'Active',
      sprint: { id: 'sprint-91', title: 'Sprint 91' },
      isArchived: false,
      type: 'PullRequest',
      number: 10,
      repo: 'bcgov/actions',
      title: 'Stale PR',
    },
    {
      projectItemId: 'item-empty-next',
      column: 'Next',
      sprint: null,
      isArchived: false,
      type: 'Issue',
      number: 20,
      repo: 'bcgov/actions',
      title: 'Unset Next issue',
    },
    {
      projectItemId: 'item-waiting-draft',
      column: 'Waiting',
      sprint: { id: 'sprint-91', title: 'Sprint 91' },
      isArchived: false,
      type: 'DraftIssue',
      number: null,
      repo: null,
      title: 'Draft card',
    },
    {
      projectItemId: 'item-already-current',
      column: 'Active',
      sprint: { id: 'sprint-92', title: 'Sprint 92' },
      isArchived: false,
      type: 'PullRequest',
      number: 30,
      repo: 'bcgov/actions',
      title: 'Already current',
    },
    {
      projectItemId: 'item-archived',
      column: 'Active',
      sprint: { id: 'sprint-91', title: 'Sprint 91' },
      isArchived: true,
      type: 'Issue',
      number: 40,
      repo: 'bcgov/actions',
      title: 'Archived',
    },
    {
      projectItemId: 'item-updated-earlier',
      column: 'Active',
      sprint: { id: 'sprint-91', title: 'Sprint 91' },
      isArchived: false,
      type: 'Issue',
      number: 50,
      repo: 'bcgov/actions',
      title: 'Updated in recentItems',
    },
  ];

  const report = await reconcileBoardSprints({
    items,
    currentSprintId: 'sprint-92',
    currentSprintTitle: 'Sprint 92',
    sprints,
    skipIds: new Set(['item-updated-earlier']),
    updateSprint: async (id) => {
      updated.push(id);
    },
    log: { info: (m) => logs.push(m), error: () => {} },
  });

  assert.deepStrictEqual(updated, ['item-stale-active', 'item-empty-next', 'item-waiting-draft']);
  assert.strictEqual(report.length, 3);
  assert.ok(report.every((r) => r.status === 'Success'));
  assert.strictEqual(report[2].repo, 'board');
  assert.strictEqual(report[2].number, 'item-waiting-draft');
  assert.strictEqual(logs.length, 3);
});

test('reconcileBoardSprints records per-item failures without aborting remaining items', async () => {
  const errors = [];
  const updated = [];
  const report = await reconcileBoardSprints({
    items: [
      {
        projectItemId: 'item-fail',
        column: 'Active',
        sprint: null,
        isArchived: false,
        type: 'Issue',
        number: 1,
        repo: 'bcgov/actions',
        title: 'Broken',
      },
      {
        projectItemId: 'item-ok',
        column: 'Next',
        sprint: null,
        isArchived: false,
        type: 'Issue',
        number: 2,
        repo: 'bcgov/actions',
        title: 'Healthy',
      },
    ],
    currentSprintId: 'sprint-92',
    currentSprintTitle: 'Sprint 92',
    sprints,
    updateSprint: async (id) => {
      if (id === 'item-fail') throw new Error('mutation rejected');
      updated.push(id);
    },
    log: { info: () => {}, error: (m) => errors.push(m) },
  });

  assert.deepStrictEqual(updated, ['item-ok']);
  assert.strictEqual(errors.length, 1);
  assert.match(errors[0], /mutation rejected/);
  assert.deepStrictEqual(
    report.map((r) => r.status),
    ['Failed', 'Success']
  );
});

test('reconcileBoardSprints enforces title, label, and author exclusions with review-request exception', async () => {
  const updated = [];
  const logs = [];
  const exclusions = {
    exact_titles: ['Dependency Dashboard'],
    title_substrings: [],
    title_prefixes: ['ZAP: '],
    exclude_labels: ['do not track'],
    authors: ['renovate[bot]'],
    unless_review_requested: true,
  };
  const emptyLabels = { totalCount: 0, nodes: [] };
  const items = [
    {
      projectItemId: 'item-title',
      column: 'Active',
      sprint: null,
      isArchived: false,
      type: 'Issue',
      number: 1,
      repo: 'bcgov/actions',
      title: 'Dependency Dashboard',
      author: { __typename: 'Bot', login: 'renovate' },
      labels: emptyLabels,
    },
    {
      projectItemId: 'item-label',
      column: 'Next',
      sprint: null,
      isArchived: false,
      type: 'Issue',
      number: 2,
      repo: 'bcgov/actions',
      title: 'Ignored issue',
      author: { __typename: 'User', login: 'someone' },
      labels: { totalCount: 1, nodes: [{ name: 'Do Not Track' }] },
    },
    {
      projectItemId: 'item-bot-no-review',
      column: 'Active',
      sprint: null,
      isArchived: false,
      type: 'PullRequest',
      number: 3,
      repo: 'bcgov/actions',
      title: 'chore(deps): bump foo',
      author: { __typename: 'Bot', login: 'renovate' },
      labels: emptyLabels,
      reviewRequests: { nodes: [] },
    },
    {
      projectItemId: 'item-bot-reviewed',
      column: 'Active',
      sprint: { id: 'sprint-91', title: 'Sprint 91' },
      isArchived: false,
      type: 'PullRequest',
      number: 4,
      repo: 'bcgov/cert-manager-proxy',
      title: 'chore(deps): security bump',
      author: { __typename: 'Bot', login: 'renovate' },
      labels: emptyLabels,
      reviewRequests: { nodes: [{ requestedReviewer: { login: 'DerekRoberts' } }] },
    },
  ];

  const report = await reconcileBoardSprints({
    items,
    currentSprintId: 'sprint-92',
    currentSprintTitle: 'Sprint 92',
    sprints,
    exclusions,
    monitoredUsers: ['DerekRoberts'],
    updateSprint: async (id) => updated.push(id),
    log: { info: (m) => logs.push(m), error: () => {} },
  });

  assert.deepStrictEqual(updated, ['item-bot-reviewed']);
  assert.strictEqual(report.length, 1);
  assert.strictEqual(logs.filter((m) => m.startsWith('Skipping board sprint sweep')).length, 3);
});

test('sprintSweepColumns combines assign_current and assign_current_if_empty without duplicates', () => {
  assert.deepStrictEqual(sprintSweepColumns(sprints), ['Active', 'Next', 'Waiting', 'Done']);
  assert.deepStrictEqual(
    sprintSweepColumns({ assign_current: ['Active', 'Done'], assign_current_if_empty: ['Done'] }),
    ['Active', 'Done']
  );
  assert.deepStrictEqual(sprintSweepColumns(null), []);
});

test('reconcileBoardSprints assigns current sprint to empty Done items and preserves existing Done sprints', async () => {
  const updated = [];
  const items = [
    {
      projectItemId: 'done-has-sprint',
      column: 'Done',
      sprint: { id: 'sprint-91', title: 'Sprint 91' },
      isArchived: false,
      type: 'PullRequest',
      number: 10,
      repo: 'bcgov/actions',
      title: 'Finished in 91',
      author: { __typename: 'User', login: 'DerekRoberts' },
      labels: { totalCount: 0, nodes: [] },
    },
    {
      projectItemId: 'done-empty',
      column: 'Done',
      sprint: null,
      isArchived: false,
      type: 'Issue',
      number: 11,
      repo: 'bcgov/actions',
      title: 'Closed between runs',
      author: { __typename: 'User', login: 'DerekRoberts' },
      labels: { totalCount: 0, nodes: [] },
    },
  ];

  const report = await reconcileBoardSprints({
    items,
    currentSprintId: 'sprint-92',
    currentSprintTitle: 'Sprint 92',
    sprints: { assign_current: [], assign_current_if_empty: ['Done'] },
    updateSprint: async (id) => updated.push(id),
    log: { info: () => {}, error: () => {} },
  });

  assert.deepStrictEqual(updated, ['done-empty']);
  assert.strictEqual(report.length, 1);
});

test('normal runs reconcile board sprints only when not backfilling', () => {
  const index = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(
    index,
    /!backfill[\s\S]*sprintSweepColumns\(config\.sprints\)[\s\S]*getBoardItemsInColumns\(projectId, sweepColumns\)/
  );
});

test('findSprintForDate matches active and completed iterations by mergedAt/closedAt', () => {
  const iterations = [
    { id: 'sprint-92', title: 'Sprint 92', startDate: '2026-12-14', duration: 14 },
    { id: 'sprint-91', title: 'Sprint 91', startDate: '2026-11-30', duration: 14 },
    { id: 'sprint-90', title: 'Sprint 90', startDate: '2026-11-16', duration: 14 },
  ];
  assert.deepStrictEqual(findSprintForDate(iterations, '2026-12-03T18:30:00Z'), {
    id: 'sprint-91',
    title: 'Sprint 91',
  });
  // Exact boundary midnight moves to the new sprint (start inclusive, end exclusive)
  assert.deepStrictEqual(findSprintForDate(iterations, '2026-12-14T00:00:00Z'), {
    id: 'sprint-92',
    title: 'Sprint 92',
  });
  assert.strictEqual(findSprintForDate(iterations, '2026-10-01T00:00:00Z'), null);
  assert.strictEqual(findSprintForDate(iterations, null), null);
  assert.strictEqual(findSprintForDate(iterations, 'not-a-date'), null);
});

test('reconcileBoardSprints uses mergedAt/closedAt for empty Done items and leaves unmatchable items empty', async () => {
  const updated = [];
  const iterations = [
    { id: 'sprint-92', title: 'Sprint 92', startDate: '2026-12-14', duration: 14 },
    { id: 'sprint-91', title: 'Sprint 91', startDate: '2026-11-30', duration: 14 },
  ];
  const report = await reconcileBoardSprints({
    items: [
      {
        projectItemId: 'done-nov',
        column: 'Done',
        sprint: null,
        isArchived: false,
        type: 'PullRequest',
        number: 1,
        repo: 'bcgov/actions',
        title: 'Merged in Nov',
        mergedAt: '2026-12-02T10:00:00Z',
      },
      {
        projectItemId: 'done-too-old',
        column: 'Done',
        sprint: null,
        isArchived: false,
        type: 'Issue',
        number: 2,
        repo: 'bcgov/actions',
        title: 'Closed before tracked iterations',
        closedAt: '2026-01-01T10:00:00Z',
      },
    ],
    currentSprintId: 'sprint-92',
    currentSprintTitle: 'Sprint 92',
    iterations,
    sprints: { assign_current: [], assign_current_if_empty: ['Done'] },
    updateSprint: async (id, sprintId) => updated.push({ id, sprintId }),
    log: { info: () => {}, error: () => {} },
  });

  assert.deepStrictEqual(updated, [{ id: 'done-nov', sprintId: 'sprint-91' }]);
  assert.strictEqual(report.length, 1);
});
