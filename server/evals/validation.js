/**
 * Validation (Spec §8.3): proves a case can tell a right answer from no answer,
 * with no agent. The case is built into a throw-away eval repository, its hidden
 * files are copied in, and each check runs before the solution and, when the case
 * has one, after it.
 */

import { rmSync } from 'node:fs';
import path from 'node:path';
import { computeValidationVerdict } from '../../shared/eval-cases.mjs';
import { assertCaseReadable } from './case-files.js';
import { applySolutionPatch, buildEvalRepository, copyHiddenFiles } from './eval-repository.js';
import { runChecks } from './check-runner.js';

/**
 * Validates the case at `revision`. Returns the record of §7.3; a validation that
 * passes makes the case `ready`, one that fails leaves it `draft` with the
 * problems in words (stored by the caller). `workRoot` belongs to this validation
 * alone and is removed when it ends.
 */
export async function validateCase({ casesRoot, caseId, kind, manifest, revision, workRoot, now = () => new Date().toISOString() }) {
  const at = now();
  try {
    try {
      await assertCaseReadable(casesRoot, caseId, manifest);
    } catch (error) {
      return { revision, at, passed: false, before: [], after: null, problems: [String(error?.message ?? error)] };
    }

    const patchesDir = path.join(casesRoot, caseId, 'checks');
    const runSide = async (tag, withSolution) => {
      const workDir = path.join(workRoot, tag);
      try {
        const { repoPath } = await buildEvalRepository({ casesRoot, caseId, manifest, workDir });
        if (withSolution) applySolutionPatch({ casesRoot, caseId, repoPath });
        copyHiddenFiles({ casesRoot, caseId, manifest, repoPath });
        const results = await runChecks({ repoPath, checks: manifest.checks, patchesDir });
        return results.map((result) => ({
          checkId: result.checkId,
          expected: result.expected,
          observed: result.scoringFailed ? 'fail' : result.observed,
          exitCode: result.exitCode,
          ms: result.ms,
          timedOut: result.timedOut,
        }));
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    };

    let before;
    try {
      before = (await runSide('before', false)).map((entry, index) => ({ ...entry, expected: manifest.checks[index].before }));
    } catch (error) {
      return { revision, at, passed: false, before: [], after: null, problems: [`The case could not be built: ${error?.message ?? error}`] };
    }
    let after = null;
    const hasSolution = manifest.solution !== null && manifest.solution !== undefined;
    if (hasSolution) {
      try {
        after = await runSide('after', true);
      } catch (error) {
        return { revision, at, passed: false, before, after: null, problems: [`The solution could not be applied: ${error?.message ?? error}`] };
      }
    }

    const { passed, problems } = computeValidationVerdict({
      kind,
      checks: manifest.checks,
      before: before.map((entry) => ({ checkId: entry.checkId, observed: entry.observed })),
      after: after?.map((entry) => ({ checkId: entry.checkId, observed: entry.observed })) ?? null,
      hasSolution,
    });
    return { revision, at, passed, before, after, problems };
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}
