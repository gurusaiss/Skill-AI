/**
 * backfillMissingModules.mjs
 * ──────────────────────────────────────────────────────────────────────────────
 * Finds every employee who completed an assessment (latest report per
 * employee + assessment) but does not yet have a post-assessment training
 * module assigned, and generates & assigns it using the standard pipeline.
 *
 * Usage (from repo root):
 *   node server/scripts/backfillMissingModules.mjs [--dry-run] [--companyId <id>]
 */

import 'dotenv/config';
import { Assessments, Reports, ModuleAssignments } from '../services/DataStore.js';
import UserStore from '../services/UserStore.js';
import { generatePostAssessmentModule } from '../routes/assessment.js';

const DRY_RUN = process.argv.includes('--dry-run');
const companyIdx = process.argv.indexOf('--companyId');
const FILTER_COMPANY = companyIdx >= 0 ? process.argv[companyIdx + 1] : null;

async function main() {
  console.log('\n=== SkillForge: Backfill Missing Post-Assessment Modules ===');
  console.log(`Mode   : ${DRY_RUN ? 'DRY RUN (no writes)' : 'LIVE (will generate & assign modules)'}`);
  if (FILTER_COMPANY) console.log(`Company: ${FILTER_COMPANY}`);
  console.log('');

  const [allReports, allAssessments, allUsers] = await Promise.all([
    Reports.getAll(),
    Assessments.getAll(),
    UserStore.getAllUsers({}),
  ]);

  const assessmentMap = new Map((allAssessments || []).map(a => [a.id, a]));
  const userMap = new Map();
  for (const u of allUsers || []) {
    if (u.userId) userMap.set(u.userId, u);
    if (u.id) userMap.set(u.id, u);
  }

  // Keep only the latest report per (userId, assessmentId)
  const latestByPair = new Map();
  const sorted = (allReports || []).slice().sort((a, b) => new Date(a.submittedAt || 0) - new Date(b.submittedAt || 0));
  for (const r of sorted) {
    const uid = r.userId || r.user_id;
    if (!uid) continue;
    const u = userMap.get(uid);
    const comp = u?.companyId || r.companyId || 'default';
    if (FILTER_COMPANY && comp !== FILTER_COMPANY) continue;
    latestByPair.set(`${uid}:::${r.assessmentId || r.assessmentTitle}`, r);
  }

  console.log(`Total completed (user, assessment) pairs: ${latestByPair.size}`);

  const missing = [];
  for (const report of latestByPair.values()) {
    const uid = report.userId || report.user_id;
    const existingMA = (await ModuleAssignments.getByUserId(uid).catch(() => []))
      .find(a => a.assessmentReportId === report.id);
    if (!existingMA) {
      missing.push(report);
    }
  }

  console.log(`Employees missing post-assessment module: ${missing.length}\n`);
  if (missing.length === 0) {
    console.log('All completed assessments already have modules assigned.');
    return;
  }

  let generated = 0, skipped = 0, failed = 0;
  for (const report of missing) {
    const uid = report.userId || report.user_id;
    const u = userMap.get(uid);
    const comp = u?.companyId || report.companyId || 'default';
    const assessment = assessmentMap.get(report.assessmentId) || null;
    console.log(`- ${report.userName || u?.name || uid} | ${report.assessmentTitle} | score=${report.score}%`);

    if (DRY_RUN) {
      generated++;
      continue;
    }

    const res = await generatePostAssessmentModule({
      assessment,
      report,
      userId: uid,
      userName: report.userName || u?.name,
      companyId: comp,
    });

    if (res.status === 'assigned' || res.status === 'already_assigned') generated++;
    else if (res.status === 'not_required') skipped++;
    else failed++;
  }

  console.log('\n════════════════════════════════');
  console.log(`Generated/Assigned : ${generated}`);
  console.log(`Skipped (disabled) : ${skipped}`);
  console.log(`Failed             : ${failed}`);
  if (DRY_RUN) console.log('\n[DRY RUN] No changes were written.');
  console.log('');
}

main().catch(e => {
  console.error('[backfillMissingModules] Fatal:', e);
  process.exit(1);
});
