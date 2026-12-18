import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import * as core from '@actions/core';
import { loadBoardRules, resolveConfigPath } from './config/board-rules.js';
import * as api from './github/api.js';
import {
  determineLinkedIssueColumn,
  determineTargetColumn,
  getConfiguredColumns,
  validateBoardColumns,
} from './utils/column-assignment.js';
import {
  findExclusion,
  findExcludedLabel,
  isReviewRequestedBy,
  isTitleExcluded,
} from './utils/exclusions.js';
import { resolveSince, sliceDateWindows } from './github/queries.js';
import {
  columnAfterAdd,
  createBoardLookup,
  formatBoardFetch,
  projectOwnerFromUrl,
} from './utils/board-lookup.js';
import { apiUsage, formatApiUsage } from './utils/api-usage.js';
import { getWatermark, saveWatermark } from './utils/watermark.js';
import {
  findSprintForDate,
  reconcileBoardSprints,
  sprintAction,
  sprintSweepColumns,
} from './utils/sprint.js';
import { formatAccessSummary, formatResultCounts, formatSummaryRow } from './utils/summary.js';
import {
  backfillSince,
  parseBackfill,
  planBackfillItem,
  shouldSaveWatermark,
} from './utils/backfill.js';

async function stampHistoricalSprint({
  projectId,
  projectItemId,
  isMerged,
  item,
  meta,
  sprintUpdatedIds,
}) {
  const eventDate = isMerged ? item.mergedAt : item.closedAt;
  const targetSprint = findSprintForDate(meta.iterations, eventDate);
  if (!targetSprint) {
    core.info(`No sprint iteration covers ${eventDate || 'unknown date'}; leaving Sprint empty.`);
    return null;
  }
  core.info(
    `Assigning sprint iteration "${targetSprint.title}" for closed/merged date ${eventDate}...`
  );
  await api.updateItemSprint(projectId, projectItemId, targetSprint.id);
  sprintUpdatedIds?.add(projectItemId);
  core.info('Sprint successfully associated!');
  return targetSprint;
}

async function run(options = {}) {
  try {
    core.info('🚀 Starting Project Automator...');

    // Dry run configuration: CLI/action input or environment variable
    const dryRun = options.dryRun !== undefined ? String(options.dryRun) : core.getInput('dry_run');
    if (dryRun === 'true' || process.env.DRY_RUN === 'true' || process.argv.includes('--dry-run')) {
      process.env.DRY_RUN = 'true';
      core.info('🔍 Running in DRY_RUN mode (read-only, mutations disabled).');
    } else {
      process.env.DRY_RUN = 'false';
    }

    // 1. Load rules.yml: resolve from local disk or fetch via GitHub API when running without checkout
    const configPathInput =
      options.configPath || core.getInput('config_path') || process.env.CONFIG_FILE || 'rules.yml';
    let resolvedConfigPath;
    try {
      resolvedConfigPath = resolveConfigPath(configPathInput);
    } catch (err) {
      if (process.env.GITHUB_REPOSITORY) {
        core.info(
          `Local config not found. Fetching '${configPathInput}' from ${process.env.GITHUB_REPOSITORY}...`
        );
        let content;
        try {
          content = await api.fetchRepoFile(configPathInput);
        } catch (fetchErr) {
          throw new Error(
            `Cannot read '${configPathInput}' from ${process.env.GITHUB_REPOSITORY}: ${fetchErr.message}. Check config_path, add actions/checkout before this step, or give the token read access to the repository contents.`,
            { cause: fetchErr }
          );
        }
        const tmpPath = path.join(os.tmpdir(), 'project-automator-rules.yml');
        fs.writeFileSync(tmpPath, content, 'utf8');
        resolvedConfigPath = tmpPath;
      } else {
        throw err;
      }
    }

    const config = loadBoardRules(resolvedConfigPath);
    const projectUrl = config.project.url;
    const { allowedOrgs, organization } = config.project;
    const maintainerRepos = config.project.repositories;
    const monitoredUsers = config.monitoredUsers;
    const windowHours = config.technical.update_window_hours;
    api.setProjectFields(config.project.fields);
    // Manual catch-up: '30d' or 'all' (empty = normal run)
    const backfill = parseBackfill(core.getInput('backfill'));

    core.info(`Configured Project URL: ${projectUrl}`);
    core.info(`Allowed Orgs: ${allowedOrgs.join(', ')}`);
    core.info(`Maintainer Repos: ${maintainerRepos.join(', ')}`);
    core.info(`Monitored Users: ${monitoredUsers.join(', ')}`);

    // 2. Resolve Project Board and Fields
    const token = api.resolveToken();
    const isDryRun = process.env.DRY_RUN === 'true';
    const isValidateOnly =
      options.validateOnly === true ||
      core.getInput('validate_only') === 'true' ||
      process.argv.includes('--validate') ||
      process.env.VALIDATE_ONLY === 'true';

    // Command-line dry runs and --validate can check the config offline; an action run needs a token
    if (!token) {
      if (process.env.GITHUB_ACTIONS === 'true' || !(isDryRun || isValidateOnly)) {
        throw new Error(api.NO_TOKEN_MESSAGE);
      }
      core.info('✔ Offline validation passed: configuration syntax and schema are valid.');
      core.warning(
        'GITHUB_TOKEN not configured; skipping remote project board connectivity, column verification, and planned mutation reporting.'
      );
      return;
    }

    // Per-owner tokens from rules.yml; a mapped owner with no token fails here, before any call
    api.setOwnerTokens(api.resolveOwnerTokens(config.tokens), projectOwnerFromUrl(projectUrl));
    for (const owner of Object.keys(config.tokens)) {
      core.info(`Owner ${owner} uses token ${api.tokenNameFor(owner)}.`);
    }

    // Start-up access check: every project, owner and repository, before any write (dry runs too)
    core.info('Checking token access...');
    const access = await api.checkAccess({
      projectUrl,
      org: organization,
      repos: maintainerRepos,
      allowedOrgs,
    });
    for (const line of access.lines) core.info(`Access: ${line}`);

    if (process.env.GITHUB_STEP_SUMMARY) {
      await core.summary.addRaw(formatAccessSummary(access)).write();
    }

    api.requireAccess(access);
    const projectId = access.projectId;
    core.info(`Resolved Project ID: ${projectId}`);

    core.info('Fetching Project Metadata & Columns...');
    const meta = await api.getProjectMetadata(projectId);
    if (!meta.statusFieldId) {
      throw new Error(
        `Status field "${config.project.fields.status}" was not found on the project board.`
      );
    }
    validateBoardColumns(getConfiguredColumns(config), meta.statusOptions);
    core.info('✔ Configured status columns verified against project board.');

    const doneColumn =
      config.board_columns.done ??
      (meta.statusOptions.some((o) => o.name === 'Done') ? 'Done' : null);
    if (!doneColumn) {
      core.warning(
        'No board_columns.done configured and no "Done" status option exists on the board; skipping closed/merged intake.'
      );
    }

    if (config.project.fields.sprint && config.sprints) {
      core.info(`Sprint Field Present: ${!!meta.sprintFieldId}`);
      if (meta.currentSprintTitle) {
        core.info(
          `Active Iteration (Sprint): "${meta.currentSprintTitle}" (ID: ${meta.currentSprintId})`
        );
      } else {
        core.info('⚠️ No active Iteration (Sprint) resolved for today.');
      }
    } else {
      core.info('Sprint tracking not configured; bypassing iteration resolution.');
    }

    core.info(`✔ Token can read all ${maintainerRepos.length} monitored repositories.`);

    if (isValidateOnly) {
      core.info('✔ Remote board connectivity and status columns validated successfully.');
      if (process.env.GITHUB_STEP_SUMMARY) {
        await core.summary
          .addRaw(
            `\n### 🔍 Validation Successful\n\n` +
              `- Configuration syntax and schema: **Valid**\n` +
              `- Project Board connectivity: **Verified** (ID: \`${projectId}\`)\n` +
              `- Configured status columns: **Verified** (${getConfiguredColumns(config).join(', ')})\n` +
              `- Monitored repositories: **All readable** (${maintainerRepos.length} repos)\n`
          )
          .write();
      }
      return;
    }

    // Membership, column and sprint: from search results, or the board's item list for cross-org items
    const board = createBoardLookup({
      projectId,
      projectOwner: projectOwnerFromUrl(projectUrl),
      fetchBoardItems: () => api.getProjectBoardItems(projectId),
    });

    // 3. Discover items: since the last successful run (or the fallback window),
    //    or, for a backfill, open + closed/merged items over the requested window, ignoring the watermark
    const runStartedAt = new Date().toISOString();
    let since;
    if (backfill) {
      since = backfillSince(backfill);
      core.info(
        `Backfill: items ${since ? `since ${since}` : 'of any age'}; watermark ignored and not saved`
      );
    } else {
      const watermark = await getWatermark(projectId);
      since = resolveSince(watermark, windowHours);
      core.info(
        watermark
          ? `Searching since last successful run: ${since}`
          : `No watermark; searching the last ${windowHours}h (since ${since})`
      );
    }
    const openOrUnmerged = await api.getRecentItems(
      organization,
      maintainerRepos,
      monitoredUsers,
      since,
      { allowedOrgs, openOnly: Boolean(backfill) }
    );
    const closedMerged = [];
    if (doneColumn) {
      if (backfill) {
        const windows = sliceDateWindows(since, new Date(runStartedAt), 30);
        for (let i = 0; i < windows.length; i++) {
          const w = windows[i];
          core.info(
            `Backfill closed/merged window ${i + 1}/${windows.length}: ${w.since || 'all'}..${w.until || 'now'}`
          );
          closedMerged.push(
            ...(await api.getClosedMergedItems(
              organization,
              maintainerRepos,
              monitoredUsers,
              w.since,
              {
                allowedOrgs,
                until: w.until,
              }
            ))
          );
        }
      } else {
        closedMerged.push(
          ...(await api.getClosedMergedItems(organization, maintainerRepos, monitoredUsers, since, {
            allowedOrgs,
          }))
        );
      }
    }
    const itemsById = new Map();
    for (const item of [...openOrUnmerged, ...closedMerged]) {
      if (!item?.id) continue;
      const prev = itemsById.get(item.id);
      if (!prev || Date.parse(item.updatedAt || 0) >= Date.parse(prev.updatedAt || 0)) {
        itemsById.set(item.id, item);
      }
    }
    const recentItems = Array.from(itemsById.values());
    core.info(`Discovered ${recentItems.length} recent items to evaluate.`);

    const summaryReport = [];
    const sprintUpdatedIds = new Set();

    // 4. Process each item sequentially
    for (const item of recentItems) {
      try {
        const itemType = item.__typename; // "Issue" or "PullRequest"
        const repoName = item.repository?.nameWithOwner;
        const number = item.number;
        const title = item.title;
        const author = item.author?.login;
        const assignees = (item.assignees?.nodes || []).map((a) => a.login);
        const isClosed = item.state === 'CLOSED' || item.state === 'MERGED';
        const isMerged = item.state === 'MERGED';
        const isDraft = itemType === 'PullRequest' && item.isDraft === true;

        core.info(`\n--- Evaluating ${itemType} #${number} inside ${repoName}: "${title}" ---`);

        const isReviewer = isReviewRequestedBy(item, monitoredUsers);
        const exclusionReason = findExclusion(
          { ...item, isReviewRequested: isReviewer },
          config.exclusions,
          monitoredUsers
        );
        if (exclusionReason) {
          core.info(`Skipping: ${exclusionReason}`);
          continue;
        }

        // Check Triggers for Board Addition
        const isMaintainerRepo = maintainerRepos.includes(repoName);
        const isAuthored = monitoredUsers.includes(author);
        const isAssigned = assignees.some((login) => monitoredUsers.includes(login));
        // Linked issues inherit the PR's author as assignee only when a monitored user wrote the PR
        const assignee = isAuthored ? author : null;

        const shouldBeAdded = isMaintainerRepo || isAuthored || isAssigned || isReviewer;
        let addReason = '';
        if (isMaintainerRepo) addReason = 'Maintainer Repo';
        else if (isAuthored) addReason = 'Authored by monitored user';
        else if (isAssigned) addReason = 'Assigned to monitored user';
        else if (isReviewer) addReason = 'Review request pending';

        if (!shouldBeAdded) {
          core.info(`Skipping: Item does not match any personal board addition trigger rules.`);
          continue;
        }

        core.info(`Match Found: item should be on board due to: "${addReason}"`);

        // Backfill only adds missing items; items already on the board (or archived) aren't re-added or moved
        if (backfill) {
          const existingState = await board.stateFor(item, repoName);
          if (existingState?.isArchived) {
            core.info(`Item ${repoName}#${number} is archived on the project board; skipping.`);
            continue;
          }
          const plan = planBackfillItem(
            existingState,
            { ...config.board_columns, done: doneColumn },
            {
              itemType,
              draft: isDraft,
              authored: isAuthored,
              isClosed,
              merged: isMerged,
            }
          );
          if (plan.action === 'skip') {
            core.info(
              plan.projectItemId
                ? `Already on the board (${plan.projectItemId}); leaving it alone.`
                : 'Closed unmerged PR not on the board; skipping.'
            );
            continue;
          }
          core.info(`Backfill: adding to the board...`);
          const newItemId = await api.addItemToProject(item.id, projectId, `${repoName}#${number}`);
          // The add returns the existing item if it was already there: never overwrite its real Status,
          // except GitHub's intake stamp (New / Active) on a confirmed-new merged PR or closed issue.
          const existing = await api.getProjectItemState(newItemId);
          const column = isClosed
            ? existing.column !== plan.column
              ? plan.column
              : null
            : columnAfterAdd(existing, plan.column);
          if (column) await api.updateItemColumn(projectId, newItemId, column);
          else core.info(`Already had Status "${existing.column}"; leaving it alone.`);

          let sprintNote = '';
          if (isClosed && config.sprints && config.project.fields.sprint && !existing.sprint) {
            const targetSprint = await stampHistoricalSprint({
              projectId,
              projectItemId: newItemId,
              isMerged,
              item,
              meta,
            });
            if (targetSprint) sprintNote = `; Sprint "${targetSprint.title}"`;
          }

          summaryReport.push({
            type: itemType,
            number,
            repo: repoName,
            title,
            status: 'Success',
            action:
              (column
                ? `Backfill: added to "${column}"`
                : `Backfill: already in "${existing.column}"`) + sprintNote,
          });
          continue;
        }

        // Board state from the search result, or the board's item list for cross-org items
        const state = await board.stateFor(item, repoName);
        if (state?.isArchived) {
          core.info(`Item ${repoName}#${number} is archived on the project board; skipping.`);
          continue;
        }
        let projectItemId = state?.projectItemId || null;
        let currentColumn = state?.column || null;
        let currentSprint = state?.sprint || null;
        let newlyAddedClosed = false;

        if (projectItemId) {
          core.info(`Item is already present on the board. Project Item ID: ${projectItemId}`);
        } else if (isClosed && itemType === 'PullRequest' && !isMerged) {
          // A PR closed without merging isn't added; only its linked issues are updated below
          core.info('Closed unmerged PR is not on the board; not adding it.');
        } else {
          core.info(`Adding item to project board...`);
          projectItemId = await api.addItemToProject(item.id, projectId, `${repoName}#${number}`);
          core.info(`Successfully added! Project Item ID: ${projectItemId}`);
          // The add returns the existing item if it was already there: use its real Status and Sprint
          const existing = await api.getProjectItemState(projectItemId);
          currentColumn = existing.column;
          currentSprint = existing.sprint;
          newlyAddedClosed = isClosed;
        }

        // --- Column Assignment ---
        core.info(`Current Column: ${currentColumn || 'None'}`);

        const targetColumn = newlyAddedClosed
          ? doneColumn || currentColumn
          : determineTargetColumn(itemType, isClosed, currentColumn, {
              merged: isMerged,
              draft: isDraft,
              authored: isAuthored,
              policy: config.board_columns,
            });
        let columnAction = '';

        if (!projectItemId) {
          columnAction = 'Not on board';
        } else if (targetColumn && targetColumn !== currentColumn) {
          core.info(`Moving Status from "${currentColumn || 'None'}" to "${targetColumn}"...`);
          await api.updateItemColumn(projectId, projectItemId, targetColumn);
          core.info(`Successfully moved column!`);
          columnAction = `Moved to "${targetColumn}"`;
        } else {
          core.info(`Status column is already set correctly to: "${targetColumn || 'None'}"`);
          columnAction = `Retained in "${currentColumn || 'None'}"`;
        }

        // --- Sprint Assignment (rules.yml sprints) ---
        const finalColumn = projectItemId ? targetColumn || currentColumn : null;
        core.info(
          `Current Sprint Field Value: ${currentSprint ? `"${currentSprint.title}"` : 'None'}`
        );

        if (config.sprints && config.project.fields.sprint) {
          if (newlyAddedClosed || (isClosed && (item.mergedAt || item.closedAt))) {
            if (!currentSprint) {
              await stampHistoricalSprint({
                projectId,
                projectItemId,
                isMerged,
                item,
                meta,
                sprintUpdatedIds,
              });
            }
          } else {
            const sprintChange = sprintAction(
              finalColumn,
              currentSprint,
              meta.currentSprintId,
              config.sprints
            );
            if (sprintChange === 'assign') {
              core.info(
                `Assigning current active sprint iteration "${meta.currentSprintTitle}"...`
              );
              await api.updateItemSprint(projectId, projectItemId, meta.currentSprintId);
              sprintUpdatedIds.add(projectItemId);
              core.info('Sprint successfully associated!');
            }
          }
        }

        // --- Assignee Check ---
        let assigneeAction = '';
        if (!isClosed && isAuthored && !isAssigned) {
          core.info(`Self-assigning authored item on GitHub...`);
          const assignment = await api.assignUserToItem(repoName, number, author);
          if (assignment === 'assigned') {
            core.info('User successfully assigned!');
            assigneeAction = 'Assignee added';
          } else if (assignment === 'skipped') {
            assigneeAction = 'Assignee skipped (no repository permission)';
          }
        }

        // --- Linked Issues Progression (Spec 3.2) ---
        if (itemType === 'PullRequest' && !newlyAddedClosed) {
          core.info('Checking for linked issues closing references...');
          const linkedIssues = await api.fetchLinkedIssuesForPullRequest(
            item.id,
            projectId,
            repoName
          );
          core.info(`Found ${linkedIssues.length} linked issues.`);

          for (const linked of linkedIssues) {
            if (isTitleExcluded(linked.title, config.exclusions)) {
              core.info(
                `Skipping linked Issue #${linked.number} inside ${linked.repository?.nameWithOwner}: excluded based on title.`
              );
              continue;
            }
            const linkedExcludedLabel = findExcludedLabel(linked.labels, config.exclusions);
            if (linkedExcludedLabel) {
              core.info(
                `Skipping linked Issue #${linked.number} inside ${linked.repository?.nameWithOwner}: excluded based on label ("${linkedExcludedLabel}").`
              );
              continue;
            }
            // Cross-org linked issues aren't in their own projectItems: use the board's item list
            if (board.isCrossOrg(linked.repository?.nameWithOwner)) {
              Object.assign(linked, {
                projectItemId: null,
                column: null,
                sprint: null,
                ...(await board.stateFor(linked, linked.repository?.nameWithOwner)),
              });
            }
            if (linked.projectItemId) {
              if (linked.isArchived) {
                core.info(
                  `Linked Issue #${linked.number} inside ${linked.repository?.nameWithOwner} is archived on the project board; skipping.`
                );
                continue;
              }
              core.info(
                `Processing linked Issue #${linked.number} inside ${linked.repository?.nameWithOwner}...`
              );

              // Ready PR -> Active, draft PR -> stays put, closed unmerged -> Next
              const linkedCurrentCol = linked.column;
              const linkedTargetCol = determineLinkedIssueColumn(
                { isClosed, merged: isMerged, draft: isDraft },
                linkedCurrentCol,
                config.board_columns,
                { isClosed: linked.isClosed }
              );

              if (linkedTargetCol && linkedTargetCol !== linkedCurrentCol) {
                core.info(
                  `Updating linked issue status column from "${linkedCurrentCol || 'None'}" to "${linkedTargetCol}"...`
                );
                await api.updateItemColumn(projectId, linked.projectItemId, linkedTargetCol);
              }

              // Inherit Sprint
              if (config.sprints && config.project.fields.sprint) {
                const linkedSprintChange = sprintAction(
                  linkedTargetCol,
                  linked.sprint,
                  meta.currentSprintId,
                  config.sprints
                );
                if (linkedSprintChange === 'assign') {
                  core.info(`Updating linked issue sprint to current active iteration...`);
                  await api.updateItemSprint(projectId, linked.projectItemId, meta.currentSprintId);
                  sprintUpdatedIds.add(linked.projectItemId);
                }
              }

              // Inherit Assignee (open issues only)
              if (!linked.isClosed && assignee) {
                await api.assignUserToItem(
                  linked.repository?.nameWithOwner,
                  linked.number,
                  assignee
                );
              }
            }
          }
        }

        summaryReport.push({
          type: itemType,
          number,
          repo: repoName,
          title,
          status: 'Success',
          action: [columnAction, assigneeAction].filter(Boolean).join('; '),
        });
      } catch (itemErr) {
        core.error(
          `Failed to process ${item.__typename} ${item.repository?.nameWithOwner}#${item.number}: ${itemErr.message}`
        );
        summaryReport.push({
          type: item.__typename,
          number: item.number,
          repo: item.repository?.nameWithOwner,
          title: item.title,
          status: 'Failed',
          action: itemErr.message,
        });
      }
    }

    // 4b. Reconcile sprints for existing board items (covers rollovers, board moves, and items closed between runs)
    if (!backfill && config.project.fields.sprint && meta.currentSprintId) {
      const sweepColumns = sprintSweepColumns(config.sprints);
      if (sweepColumns.length > 0) {
        const boardItems = await api.getBoardItemsInColumns(projectId, sweepColumns);
        const sweepReport = await reconcileBoardSprints({
          items: boardItems,
          currentSprintId: meta.currentSprintId,
          currentSprintTitle: meta.currentSprintTitle,
          iterations: meta.iterations,
          sprints: config.sprints,
          exclusions: config.exclusions,
          monitoredUsers,
          skipIds: sprintUpdatedIds,
          updateSprint: (itemId, sprintId = meta.currentSprintId) =>
            api.updateItemSprint(projectId, itemId, sprintId),
          log: core,
        });
        summaryReport.push(...sweepReport);
      }
    }

    // 5. Generate beautiful job summary
    core.info('\n--- Generating Run Summary ---');
    let summaryHtml = `### 🚀 Project Automator Summary\n\n`;
    summaryHtml += `| Item | Title | Status | Result |\n`;
    summaryHtml += `| :--- | :--- | :--- | :--- |\n`;

    let hasFailure = false;
    for (const s of summaryReport) {
      if (s.status === 'Failed') hasFailure = true;
      summaryHtml += formatSummaryRow(s);
    }

    summaryHtml += formatResultCounts(summaryReport);
    summaryHtml += formatBoardFetch(board.stats);
    summaryHtml += formatApiUsage(apiUsage, await api.getRateLimit());
    if (process.env.GITHUB_STEP_SUMMARY) {
      await core.summary.addRaw(summaryHtml).write();
    } else {
      core.info(summaryHtml);
    }

    // Only a fully successful normal run moves the watermark forward, so failed items are retried
    if (shouldSaveWatermark({ backfill, hasFailure })) {
      await saveWatermark(projectId, runStartedAt);
    }

    if (hasFailure) {
      const failed = summaryReport.filter((s) => s.status === 'Failed').length;
      throw new Error(
        `${failed} item(s) failed to sync to the project board; the rest were processed. See the summary.`
      );
    }

    core.info('🎉 All operations completed successfully.');
  } catch (error) {
    core.setFailed(`Engine execution crashed: ${error.message}`);
    throw error;
  }
}

export { run };

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    const scriptPath = fileURLToPath(import.meta.url);
    const entryPath = path.resolve(process.argv[1]);
    return scriptPath === entryPath || fs.realpathSync(scriptPath) === fs.realpathSync(entryPath);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  run().catch(() => {
    process.exitCode = 1;
  });
}
