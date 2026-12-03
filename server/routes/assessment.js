/**
 * assessment.js — JD + Job Role driven assessments
 * All data persisted to Supabase via DataStore (falls back to JSON files)
 *
 * Flow:
 * 1. Admin/Manager creates assessment → selects employee(s) or group
 * 2. System fetches employee's jobRole + JD from their profile
 * 3. AI generates UNIQUE questions per employee (even same JD → different questions via seed)
 * 4. Assessment assigned per employee
 * 5. Employee sees it on their assessment date
 * 6. Employee submits → report generated
 * 7. Report visible to employee + admin + manager
 */
import express from 'express';
import { authenticate, requireRole, requirePermission } from '../middleware/auth.js';
import { getEffectivePermissions } from '../services/permissions.js';
import { llmLimiter } from '../middleware/rateLimiters.js';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { randomUUID } from 'crypto';
import multer from 'multer';
import UserStore from '../services/UserStore.js';
import { Assessments, Submissions, Reports, RoleLibrary, ModuleAssignments, GeneratedContent, AssessmentThresholds, Groups, Companies, QuestionBankVersions, EmployeeAssessmentAssignments, Reminders, PlatformSettings, PendingModules } from '../services/DataStore.js';
import EmailService from '../services/EmailService.js';
import * as db from '../db/store.js';
import { generateQuestionsFromJD } from '../services/AssessmentGenerator.js';
import { getApprovedBankCached } from '../services/QuestionBankCache.js';
import GeminiService from '../services/GeminiService.js';
import LLMCache from '../services/LLMCache.js';
import { generateSessionQuiz, ensureAllSessionQuizzes } from '../services/SessionQuizGenerator.js';
import { getVisibleEmployeeIds, canActAsManager } from '../services/ManagerScope.js';
import { QUIZ_MIX, normalizeTypeName } from '../services/QuestionMix.js';
import { startDeepContentJob } from '../services/SessionContentGenerator.js';
import { ratingFromPercent, ratingForReport, readinessFromRating, percentFromCounts } from '../services/grading.js';
import { ASSESSMENT_DURATION_MINUTES, normalizeDuration } from '../services/assessmentDefaults.js';
import { resolveWindow, parseWindowInput } from '../services/assessmentSchedule.js';
import { isRemovedFromAssessment, clearTombstones, deleteEmployeeAssignment, editEmployeeWindow, deleteAssessmentCascade } from '../services/assessmentRoster.js';
import { toListAssessment, toListReport } from '../services/assessmentListView.js';
import { loadAssessmentRows, loadSubmissionRows, loadPendingRows, ensureUsers, deduplicateAssessmentRows } from '../services/reports/reportLoader.js';
import { buildSummary, safeFilename, STATUS as REPORT_STATUS, timeTakenSeconds } from '../services/reports/reportData.js';
import { buildAssessmentWorkbook, buildAllReportsWorkbook, buildIndividualWorkbook, buildTableWorkbook } from '../services/reports/xlsxReports.js';
import { buildConsolidatedPdf, buildIndividualPdf, buildTablePdf } from '../services/reports/pdfReports.js';
import { buildConsolidatedDocx, buildIndividualDocx, buildTableDocx } from '../services/reports/docxReports.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
import { DATA_DIR } from '../config/dataDir.js';
import { answerLetters, optionLetter, isMcqCorrect, isMultiAnswer, acceptedTextAnswers } from '../services/answerMatching.js';

const router = express.Router();

// Platform-wide default when a caller doesn't specify a question count for a
// fresh generation — matches roles.js's own default (50). Never used to cap
// or truncate an APPROVED bank; that path always delivers bank.length,
// unconditionally, elsewhere in this file.
const DEFAULT_GENERATION_QUESTION_COUNT = 50;

// Unbiased Fisher-Yates shuffle — reorders only, never drops/adds items.
// Replaces the biased `sort(() => Math.random() - 0.5)` pattern previously
// used to both reorder AND (bug) resample per-employee question subsets.
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Tenant scoping: an admin/manager may only act on assessments within their own
// company ('default' company stays open for single-tenant installs; superadmin is global).
function canAccessAssessment(actor, assessment) {
  if (!actor || !assessment) return false;
  if (actor.role === 'superadmin') return true;
  const actorCompany = actor.companyId || 'default';
  const assessmentCompany = assessment.companyId || 'default';
  if (actorCompany === 'default') return true;
  return actorCompany === assessmentCompany;
}

// Strips internal provenance/generation metadata that must be stored (Issue
// 10) but never shown to the employee taking the assessment.
function stripInternalMetadata(q) {
  const { sourceFile, sourceSection, sourceType, generatedFrom, stakeholderFlag, processDeliveryFlag, createdAt, regenerationVersion, isManual, ...safe } = q || {};
  return safe;
}

// Version-backed assessments (Role Library approve-assessment flow) no longer
// embed question text on employeeAssignments — only a roster entry. Admin/
// manager-facing views (question preview/edit panels, exports) still expect
// `employeeAssignments[i].questions` to be populated, so this hydrates it back
// on read for privileged callers, without ever writing it back to storage.
async function hydrateAssignmentsForAdmin(assessment, { shared = false } = {}) {
  if (!assessment?.questionBankVersionId || !Array.isArray(assessment.employeeAssignments)) return assessment;
  const version = await getApprovedBankCached(assessment.questionBankVersionId);
  if (!version?.questions?.length) return assessment;
  // Only locked questions are delivered/visible in the assessment.
  // Never fall back to unlocked questions.
  const allowedBank = version.questions.filter(q => q.locked === true || q.locked === 'true');
  const byId = new Map(allowedBank.map(q => [q.id, q]));
  const eaaRows = await EmployeeAssessmentAssignments.getByAssessment(assessment.id);
  const orderByUser = new Map(eaaRows.map(r => [r.user_id, r.question_order]));
  const windowByUser = new Map(eaaRows.map(r => [r.user_id, { startAt: r.start_at || null, dueAt: r.due_at || null }]));
  return {
    ...assessment,
    employeeAssignments: assessment.employeeAssignments.map(rawEa => {
      // Surface each employee's own schedule to the admin table.
      const w = windowByUser.get(rawEa.userId);
      const ea = w ? { ...rawEa, startAt: rawEa.startAt || w.startAt, dueAt: rawEa.dueAt || w.dueAt } : rawEa;
      // Mirrors resolveEmployeeQuestions' precedence so an admin previewing an
      // employee's paper sees exactly what that employee gets: a locked
      // (started/submitted) assignment keeps its embedded set; anything else
      // resolves against the current approved bank. Previously this returned
      // early on any embedded array, so admin previews kept showing a stale
      // 10-question set for employees who will actually receive the full bank.
      if (isAssignmentLocked(ea) && Array.isArray(ea.questions)) return ea;
      const order = orderByUser.get(ea.userId) || allowedBank.map(q => q.id);
      const resolved = order.map(qid => byId.get(qid)).filter(Boolean);
      if (resolved.length === 0) return ea;
      // shared mode: every employee of a version-backed assessment gets the
      // SAME frozen bank in a different order, so instead of repeating
      // 300 question objects per employee send the ids once per employee and
      // the bank once per assessment (clients rebuild `questions` from it).
      if (shared) return { ...ea, questionIds: resolved.map(q => q.id) };
      return { ...ea, questions: resolved };
    }),
    ...(shared ? { sharedQuestions: allowedBank } : {}),
  };
}

/**
 * Single source of truth for "which questions does this employee actually get".
 *
 * The versioned Role Library flow stores the frozen bank + this employee's
 * shuffle order in question_bank_versions / employee_assessment_assignments,
 * and stores NO question text on the roster entry. The legacy ad-hoc flow
 * (POST /api/assessments) embeds `questions` directly on the assignment —
 * historically capped at 10 by that route's `questionCount` default.
 *
 * The bug this fixes: every read site checked the embedded array FIRST, so a
 * stale 10-question embed permanently shadowed a 320-question approved bank,
 * and re-approving the role changed nothing for that employee.
 *
 * The started/submitted guard is NOT defensive politeness — it is required for
 * correctness. normaliseResponses() and scoreSubmission() index answers
 * POSITIONALLY, so swapping the question set under someone who has already
 * started would misalign every stored answer and silently corrupt their score.
 * Only not-yet-started assignments are re-pointed at the full approved bank.
 */
function isAssignmentLocked(assignment) {
  if (!assignment) return false;
  return Boolean(assignment.startedAt) || ['in_progress', 'submitted'].includes(assignment.status);
}

export async function resolveEmployeeQuestions(assessment, assignment, userId, prefetchedEaa) {
  if (!assignment) return { questions: null, source: null };

  const locked = isAssignmentLocked(assignment);
  const embedded = Array.isArray(assignment.questions)
    ? assignment.questions.map(stripInternalMetadata)
    : null;

  // A locked (started/submitted) assignment with embedded questions keeps
  // exactly what it was served. Version-backed assignments hold no embedded
  // array, so they must still resolve from questionBankVersionId below.
  if (locked && embedded) {
    return { questions: embedded, source: 'embedded' };
  }

  if (assessment?.questionBankVersionId) {
    try {
      const [eaa, version] = await Promise.all([
        prefetchedEaa !== undefined ? prefetchedEaa : EmployeeAssessmentAssignments.getOne(assessment.id, userId),
        getApprovedBankCached(assessment.questionBankVersionId),
      ]);
      if (version?.questions?.length) {
        // Only locked questions are delivered to employees in assessments.
        // If NO questions are marked locked, fail-safe to empty array (never leak unlocked questions).
        const allowedBank = version.questions.filter(q => q.locked === true || q.locked === 'true');
        const byId = new Map(allowedBank.map(q => [q.id, q]));
        const storedOrder = eaa?.question_order?.length ? eaa.question_order : [];

        // THE 10-question bug: the stored order was previously trusted as
        // "the complete set" (order.length === what the employee gets). If a
        // role's approved bank grows (e.g. re-approved with 30 questions
        // after the employee was originally assigned against a 10-question
        // version), the employee's question_order — still just 10 ids —
        // silently capped them at 10 forever, even though Job Library shows
        // the full 30 and the assessment's own questionCount says 30.
        //
        // Fix: keep whatever ordering the employee already has for ids still
        // present in the CURRENT approved locked version, then append any locked
        // questions that order doesn't cover yet.
        //
        // Only append missing questions when the assignment has NOT started yet
        // (or has no stored order), so an in-progress/submitted attempt never
        // has its question count or positions altered mid-flight.
        const orderedIds = storedOrder.filter(qid => byId.has(qid));
        const missingIds = (!locked || orderedIds.length === 0)
          ? allowedBank.map(q => q.id).filter(qid => !orderedIds.includes(qid))
          : [];
        const order = [...orderedIds, ...missingIds];

        if (missingIds.length > 0 && !locked) {
          console.warn(`[assessment] question_order for assessment=${assessment.id} user=${userId} covered ${orderedIds.length}/${allowedBank.length} approved locked questions — reconciled by appending ${missingIds.length} missing question(s).`);
          // Persist the reconciliation so it's stable across requests instead
          // of being silently recomputed every time — this is the only write
          // on an otherwise read path, fires only when there's something to
          // fix, and (via updateQuestionOrder) never touches status/scoring.
          EmployeeAssessmentAssignments.updateQuestionOrder(assessment.id, userId, order)
            .catch(e2 => console.warn('[assessment] Failed to persist reconciled question_order:', e2.message));
        }

        const resolved = order.map(qid => byId.get(qid)).filter(Boolean).map(stripInternalMetadata);
        if (resolved.length > 0) return { questions: resolved, source: 'version' };
      }
    } catch (e) {
      console.warn(`[assessment] Version resolve failed for ${assessment.id}/${userId}:`, e.message);
    }
  }

  return embedded ? { questions: embedded, source: 'embedded' } : { questions: null, source: null };
}

// Adds employees to an existing assessment, or resets an existing employee's
// attempt so they can take it again. Same questions either way: version-backed
// assessments keep (or get) a shuffle of the frozen bank, legacy assessments
// copy a shuffled set from an existing roster entry. Earlier attempts are kept
// on the roster entry under `attempts` and old reports are never deleted.
async function assignEmployeesToAssessment({ assessmentId, users, startAt, dueAt, assignedBy, retake = false }) {
  const assessment = await Assessments.getById(assessmentId);
  if (!assessment) return { error: 'Assessment not found', status: 404 };
  if (assessment.isActive === false) {
    return { error: 'This assessment was replaced by a newer version. Assign employees from the current assessment instead.', status: 400 };
  }

  const roster = Array.isArray(assessment.employeeAssignments) ? [...assessment.employeeAssignments] : [];
  const versionBacked = Boolean(assessment.questionBankVersionId);
  let bankIds = null;
  let templateQuestions = null;
  if (versionBacked) {
    const version = await getApprovedBankCached(assessment.questionBankVersionId);
    const lockedVersionQuestions = (version?.questions || []).filter(q => q.locked === true || q.locked === 'true');
    bankIds = lockedVersionQuestions.map(q => q.id);
    if (bankIds.length === 0) return { error: 'This assessment has no locked questions to assign', status: 400 };
  } else {
    const rawTemplate = roster.find(ea => Array.isArray(ea.questions) && ea.questions.length > 0)?.questions || null;
    const lockedTemplate = (rawTemplate || []).filter(q => q.locked === true || q.locked === 'true');
    templateQuestions = lockedTemplate.length > 0 ? lockedTemplate : rawTemplate;
    if (!templateQuestions || templateQuestions.length === 0) return { error: 'This assessment has no questions to assign', status: 400 };
  }

  const nowIso = new Date().toISOString();
  const added = [];
  const reassigned = [];
  const skipped = [];
  const eaaRows = [];

  for (const user of users) {
    const userId = user.userId || user.id;
    const idx = roster.findIndex(ea => ea.userId === userId);
    const existing = idx >= 0 ? roster[idx] : null;

    if (existing && existing.status === 'submitted' && !retake) {
      skipped.push({ userId, name: user.name, reason: 'Already completed this assessment' });
      continue;
    }

    let questionOrder = null;
    if (versionBacked) {
      const prior = existing ? await EmployeeAssessmentAssignments.getOne(assessment.id, userId).catch(() => null) : null;
      questionOrder = prior?.question_order?.length ? prior.question_order : shuffle(bankIds);
    }

    let entry;
    if (existing) {
      const attempts = Array.isArray(existing.attempts) ? [...existing.attempts] : [];
      if (existing.status === 'submitted' || existing.startedAt || existing.attemptStartedAt) {
        attempts.push({
          status: existing.status,
          attemptNumber: existing.attemptNumber || attempts.length + 1,
          assignedAt: existing.assignedAt || null,
          startedAt: existing.startedAt || null,
          attemptStartedAt: existing.attemptStartedAt || null,
          submittedAt: existing.submittedAt || null,
          timeTakenSeconds: existing.timeTakenSeconds ?? null,
          scoring: existing.scoring || null,
          archivedAt: nowIso,
        });
      }
      // Drop the previous attempt's answers/score (and its start/time-taken
      // snapshot) so the employee starts clean.
      const { responses, scoring, score, report, timeTakenSeconds: _tt, attemptNumber: _an, attemptStartUnknown: _au, ...rest } = existing;
      entry = { ...rest, status: 'assigned', assignedAt: nowIso, startedAt: null, attemptStartedAt: null, submittedAt: null, startAt, dueAt, assignedBy, attempts };
      roster[idx] = entry;
      reassigned.push({ userId, name: user.name });
    } else {
      entry = {
        userId,
        userName: user.name,
        userEmail: user.email,
        jobRole: user.jobRole || '',
        status: 'assigned',
        assignedAt: nowIso,
        startedAt: null,
        attemptStartedAt: null,
        submittedAt: null,
        startAt,
        dueAt,
        assignedBy,
      };
      if (!versionBacked) entry.questions = shuffle(templateQuestions);
      roster.push(entry);
      added.push({ userId, name: user.name });
    }

    if (versionBacked) {
      eaaRows.push({
        assessmentId: assessment.id,
        userId,
        questionBankVersionId: assessment.questionBankVersionId,
        questionOrder,
        status: 'assigned',
        assignedAt: nowIso,
        startAt,
        dueAt,
      });
    }
  }

  if (added.length === 0 && reassigned.length === 0) {
    return { assessment, added, reassigned, skipped };
  }

  if (eaaRows.length > 0) await EmployeeAssessmentAssignments.bulkCreate(eaaRows);

  // Re-read just before writing so a submission that landed while we were
  // working is not overwritten by our copy of the roster.
  const fresh = await Assessments.getById(assessmentId);
  const freshRoster = Array.isArray(fresh?.employeeAssignments) ? fresh.employeeAssignments : [];
  const touched = new Map(roster.filter(ea => [...added, ...reassigned].some(x => x.userId === ea.userId)).map(ea => [ea.userId, ea]));
  const merged = freshRoster.map(ea => touched.get(ea.userId) || ea);
  for (const [uid, ea] of touched) if (!merged.some(m => m.userId === uid)) merged.push(ea);

  const targetUsers = [...new Set([...(fresh?.targetUsers || assessment.targetUsers || []), ...touched.keys()])];
  // An explicit assign is the one thing that lifts a "deleted from this assessment" tombstone.
  const removedAssignments = clearTombstones(fresh?.removedAssignments, [...touched.keys()]);
  await Assessments.update(assessmentId, { employeeAssignments: merged, targetUsers, removedAssignments, updatedAt: nowIso });
  return { assessment: { ...fresh, employeeAssignments: merged, targetUsers, removedAssignments }, added, reassigned, skipped };
}

// ── Normalise answers from frontend into a dense array indexed by question pos ─
// Frontend sends: answers: [{questionIndex:0, answer:'B) ...'}, ...]
// Legacy format:  responses: [{answer:'B'}, ...]   (index-ordered)
// Both are normalised to:  responsesArr[i] = { answer: string }
function normaliseResponses(rawAnswers, rawResponses, questionCount) {
  // Prefer the new `answers` field (sent by Assessment.jsx)
  if (Array.isArray(rawAnswers) && rawAnswers.length > 0) {
    const arr = new Array(questionCount).fill(null).map(() => ({ answer: '' }));
    rawAnswers.forEach(a => {
      if (a && typeof a.questionIndex === 'number' && a.questionIndex >= 0 && a.questionIndex < questionCount) {
        arr[a.questionIndex] = { answer: String(a.answer ?? '') };
      }
    });
    return arr;
  }
  // Fallback to legacy `responses` field
  if (Array.isArray(rawResponses) && rawResponses.length > 0) {
    const arr = new Array(questionCount).fill(null).map(() => ({ answer: '' }));
    rawResponses.forEach((r, i) => {
      if (i < questionCount) arr[i] = { answer: String(r?.answer ?? '') };
    });
    return arr;
  }
  return new Array(questionCount).fill({ answer: '' });
}

// ── Performance classification ─────────────────────────────────────────────────
export const DEFAULT_THRESHOLDS = [
  { min: 95, label: 'Outstanding',                  color: '#10B981' },
  { min: 85, label: 'Excellent',                    color: '#22C55E' },
  { min: 75, label: 'Good',                         color: '#84CC16' },
  { min: 60, label: 'Average',                      color: '#EAB308' },
  { min: 40, label: 'Needs Improvement',            color: '#F97316' },
  { min: 0,  label: 'Critical Improvement Required',color: '#EF4444' },
];

// Accepts optional custom thresholds array (from company/role config)
export function classifyPerformance(score, customThresholds) {
  const thresholds = (Array.isArray(customThresholds) && customThresholds.length > 0)
    ? customThresholds
    : DEFAULT_THRESHOLDS;
  for (const t of thresholds) {
    if (score >= t.min) return { label: t.label, color: t.color, score };
  }
  return { label: 'Critical Improvement Required', color: '#EF4444', score };
}

// GET /api/assessments/generated-content — list all AI-generated content for this company
router.get('/generated-content', authenticate, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const companyId = req.user.companyId || 'default';
    const all = await GeneratedContent.getByCompany(companyId);
    res.json({ success: true, data: all || [] });
  } catch (e) {
    console.error('[assessments GET generated-content]', e.message);
    res.status(500).json({ success: false, error: 'Failed to load content' });
  }
});

// GET /api/assessments/thresholds — return company thresholds
router.get('/thresholds', authenticate, async (req, res) => {
  try {
    const companyId = req.user.companyId || 'default';
    const saved = await AssessmentThresholds.getByCompany(companyId);
    res.json({ success: true, data: { thresholds: saved?.thresholds || DEFAULT_THRESHOLDS } });
  } catch (e) {
    console.error('[assessments GET thresholds]', e.message);
    res.status(500).json({ success: false, error: 'Failed to load thresholds' });
  }
});

// PUT /api/assessments/thresholds — update company thresholds (admin only)
router.put('/thresholds', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const companyId = req.user.companyId || 'default';
    const { thresholds } = req.body;
    if (!Array.isArray(thresholds) || thresholds.length < 2) {
      return res.status(400).json({ success: false, error: 'Provide at least 2 threshold entries' });
    }
    const saved = await AssessmentThresholds.upsert(companyId, thresholds);
    res.json({ success: true, data: saved });
  } catch (e) {
    console.error('[assessments PUT thresholds]', e.message);
    res.status(500).json({ success: false, error: 'Failed to save thresholds' });
  }
});

function getReadinessLevel(score) {
  if (score >= 85) return 'Ready for Advanced Responsibilities';
  if (score >= 70) return 'Ready with Minor Gaps';
  if (score >= 55) return 'Needs Targeted Development';
  return 'Requires Significant Training Before Progression';
}

// ── Answer evaluation helpers ─────────────────────────────────────────────────

// Remove all punctuation and symbols, collapse whitespace.
// "If-Else" → "if else", "AHT!" → "aht", "call centre" → "call centre"
function normalizeAnswer(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[''`]/g, '')           // drop apostrophes (don't → dont)
    .replace(/[-–—_/\\|]/g, ' ')    // hyphens/slashes → space (if-else → if else)
    .replace(/[^\w\s]/g, ' ')        // drop remaining punctuation
    .replace(/\s+/g, ' ')
    .trim();
}

// Common words that carry no meaning for answer comparison
const STOP_WORDS = new Set([
  'the','a','an','is','are','was','were','be','been','being',
  'have','has','had','do','does','did','will','would','could',
  'should','may','might','must','can','of','in','on','at','to',
  'for','with','by','from','up','about','into','through',
  'and','or','but','if','then','that','this','it','its',
  'not','no','so','as','than','when','where','which','who',
  'how','what','we','they','he','she','you','i','my','our',
  'their','your','his','her','also','very','used','use',
]);

// Simple suffix stemming so "handling"/"handled"/"handles" all match "handle"
function stem(w) {
  return w
    .replace(/ing$/, '')
    .replace(/tions?$/, 't')
    .replace(/ments?$/, '')
    .replace(/nesses?$/, '')
    .replace(/iers?$/, 'y')
    .replace(/ies$/, 'y')
    .replace(/ers?$/, '')
    .replace(/es$/, '')
    .replace(/s$/, '');
}

function getKeywords(norm) {
  return norm.split(/\s+/).filter(w => w.length > 1 && !STOP_WORDS.has(w));
}

// Fraction of correct-answer keywords present in the user answer (with stemming)
function keywordOverlap(uaNorm, caNorm) {
  const caKW = getKeywords(caNorm);
  if (caKW.length === 0) return 1;
  const uaSet = new Set(getKeywords(uaNorm));
  const uaStemSet = new Set([...uaSet].map(stem));
  let matched = 0;
  for (const k of caKW) {
    if (uaSet.has(k) || uaStemSet.has(stem(k))) matched++;
  }
  return matched / caKW.length;
}

// Core answer evaluator — shared by fill_blank and subjective
function isAnswerCorrect(userAnswer, correctAnswer, type) {
  const uaNorm = normalizeAnswer(userAnswer);
  const caNorm = normalizeAnswer(correctAnswer);

  // 1. Exact match after full normalization (handles case, hyphens, punctuation)
  if (uaNorm === caNorm) return true;
  if (!uaNorm) return false;

  // 2. The correct answer (normalized) is fully contained in the user answer
  //    e.g. user wrote a longer but correct sentence
  if (caNorm.length > 2 && uaNorm.includes(caNorm)) return true;

  // 3. The user answer is fully contained in the correct answer
  //    e.g. correct = "average handle time", user = "average handling time"
  if (uaNorm.length > 2 && caNorm.includes(uaNorm)) return true;

  const caWords = caNorm.split(/\s+/).filter(Boolean);
  const overlap = keywordOverlap(uaNorm, caNorm);

  if (type === 'fill_blank' || type === 'fill_in_blank') {
    // Short answer (≤3 key words): require high match — "if else" must not accept "loop"
    const caKW = getKeywords(caNorm);
    const threshold = caKW.length <= 2 ? 0.8 : caWords.length <= 5 ? 0.65 : 0.5;
    return overlap >= threshold;
  }

  // Subjective: minimum meaningful length + 30% keyword coverage
  return uaNorm.length >= 5 && (getKeywords(caNorm).length === 0 || overlap >= 0.3);
}

// ── Score a submission ────────────────────────────────────────────────────────
// responses: dense array of { answer: string } indexed by question position
function scoreSubmission(questions, responses, passThreshold = 80, customThresholds) {
  let correct = 0;
  let total = 0;
  const breakdown = [];

  questions.forEach((q, i) => {
    const resp = responses[i] || { answer: '' };
    const userAnswer = resp.answer || '';
    let isCorrect = false;
    const isMcq = q.type === 'mcq' || q.type === 'multiple_choice';

    if (isMcq) {
      // Letter-set comparison: case-insensitive, supports several correct options.
      isCorrect = isMcqCorrect(userAnswer, q);
    } else {
      // Any one accepted alternative ("a || b" or an array) is enough.
      const kind = (q.type === 'fill_blank' || q.type === 'fill_in_blank') ? 'fill_blank' : 'subjective';
      isCorrect = acceptedTextAnswers(q.answer).some(alt => isAnswerCorrect(userAnswer, alt, kind));
    }

    total++;
    if (isCorrect) correct++;

    // Full text of every correct option (e.g. "B) To install dependencies...")
    let correctOptionText = Array.isArray(q.answer) ? q.answer.join(' || ') : q.answer;
    if (isMcq && Array.isArray(q.options)) {
      const wanted = answerLetters(q.answer, q.options);
      const found = q.options.filter(opt => wanted.has(optionLetter(opt)));
      if (found.length) correctOptionText = found.join(' || ');
    }

    breakdown.push({
      questionIndex: i,
      question: q.question,
      type: q.type,
      options: q.options || null,
      multipleCorrect: isMcq && isMultiAnswer(q),
      userAnswer: userAnswer || null,      // null = no answer (displayed as "(no answer)")
      correctAnswer: q.answer,
      correctOptionText,
      isCorrect,
      skillArea: q.skillArea || 'General',
      explanation: q.explanation || '',
    });
  });

  // rawScore is the exact, unrounded percentage. The letter grade and the
  // pass/fail decision use it; `score` is the rounded value shown in the UI.
  const rawScore = percentFromCounts(correct, total);
  const score = Math.round(rawScore);
  // Rating scale (Expert / Intermediate / Basic / No Rating) replaces the letter
  // grade. `grade` and `passed` are still stored for old consumers but are no
  // longer shown anywhere.
  const rating = ratingFromPercent(rawScore);
  const grade = rating === 'Expert' ? 'A' : rating === 'Intermediate' ? 'B' : 'C';

  // Skill area breakdown for the report
  const skillAreas = {};
  breakdown.forEach(b => {
    if (!skillAreas[b.skillArea]) skillAreas[b.skillArea] = { correct: 0, total: 0 };
    skillAreas[b.skillArea].total++;
    if (b.isCorrect) skillAreas[b.skillArea].correct++;
  });

  // Skill breakdown list (for bar charts)
  const skillBreakdown = Object.entries(skillAreas).map(([skill, v]) => ({
    skill,
    correct: v.correct,
    total: v.total,
    pct: Math.round((v.correct / v.total) * 100),
  }));

  const strengths = Object.entries(skillAreas).filter(([, v]) => v.correct / v.total >= 0.7).map(([k]) => k);
  const weakAreas = Object.entries(skillAreas).filter(([, v]) => v.correct / v.total < 0.7).map(([k]) => k);

  // Missing competencies: skill areas with 0% score
  const missingCompetencies = Object.entries(skillAreas)
    .filter(([, v]) => v.correct === 0)
    .map(([k]) => k);

  const performanceClassification = classifyPerformance(score, customThresholds);
  const readinessLevel = readinessFromRating(rating);

  // Recommended learning areas derived from weak/missing areas
  const recommendedLearningAreas = [...new Set([...missingCompetencies, ...weakAreas])];

  // passThreshold/passed are persisted onto every report (spread verbatim by
  // the /submit route), so every later consumer — employee report, manager
  // dashboard, exports — can use the SAME pass/fail fact for this submission
  // instead of re-deriving it from a different, possibly stale assumption.
  const passed = rawScore + 1e-9 >= passThreshold;

  return { score, rawScore, rating, grade, correct, total, breakdown, skillAreas, skillBreakdown, strengths, weakAreas, missingCompetencies, performanceClassification, readinessLevel, recommendedLearningAreas, passThreshold, passed };
}

// ─────────────────────────────────────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────────────────────────────────────

// List payload. Default is LIGHT (no question text, answers or per-question
// breakdown; roster keeps ids/status/dates/scalar scores) and costs no
// per-assessment lookups. `?full=1` restores the old fully-hydrated payload.
// Detail (questions, shared bank) comes from GET /api/assessments/:id.
async function buildListPayload(rows, req) {
  if (req.query?.full === '1') {
    const isAdminList = req.user.role === 'admin' || req.user.role === 'superadmin';
    const isMgr = !isAdminList && canActAsManager(req.user);
    return (isAdminList || isMgr) ? Promise.all(rows.map(a => hydrateAssignmentsForAdmin(a))) : rows;
  }
  return rows.map(toListAssessment);
}

/**
 * GET /api/assessments
 * All assessments — admin sees all company assessments, manager sees only assessments for their group employees
 */
router.get('/', authenticate, async (req, res) => {
  try {
    const assessments = await Assessments.getAll() || [];
    const companyId = req.user?.companyId || 'default';

    // Company isolation first
    const companyFiltered = (companyId && companyId !== 'default')
      ? assessments.filter(a => !a.companyId || a.companyId === companyId)
      : assessments;

    const isAdminList = req.user.role === 'admin' || req.user.role === 'superadmin';
    if (!isAdminList && canActAsManager(req.user)) {
      // Manager: only assessments that include at least one of their visible
      // employees (Groups union the durable manager_id path) — was Groups-only
      // and gated on the raw current role, missing manager_id-linked employees
      // and 403-adjacent-behaving for an access-grant manager viewing as employee.
      const myEmpIds = await getVisibleEmployeeIds(req.user);
      const result = myEmpIds.size === 0
        ? []
        : companyFiltered.filter(a =>
            a.createdBy === req.user.userId ||
            a.employeeAssignments?.some(ea => myEmpIds.has(ea.userId)) ||
            a.targetUsers?.some(uid => myEmpIds.has(uid))
          );
      return res.json({ success: true, data: await buildListPayload(result, req), error: null });
    }

    const result = isAdminList
      ? companyFiltered
      : companyFiltered.filter(a =>
          a.employeeAssignments?.some(ea => ea.userId === req.user.userId) ||
          a.targetUsers?.includes(req.user.userId)
        );

    res.json({ success: true, data: await buildListPayload(result, req), error: null });
  } catch (e) {
    console.error('[assessments GET /]', e.message);
    res.status(500).json({ success: false, data: null, error: 'Failed to load assessments' });
  }
});

/**
 * POST /api/assessments
 * Create assessment — admin/manager only
 */
router.post('/', authenticate, requireRole('admin', 'manager'), requirePermission('assessments.create'), async (req, res) => {
  try {
    const {
      title,
      targetUsers = [],
      targetGroup: _targetGroup,
      groupId,
      // No default: absent means "deliver the role's ENTIRE approved bank".
      // This used to default to 10, which silently cut a 320-question approved
      // bank down to 10 for every employee — the single most-reported bug.
      // An explicit value is still honoured as a deliberate admin-chosen cap.
      questionCount,
      questionTypes,
      assessmentDate,
      deadline,
      duration = ASSESSMENT_DURATION_MINUTES,
      difficulty, // 'easy' | 'medium' | 'hard' | undefined — filter from role question bank if set
      easyPct,    // percentage of easy questions when pulling from bank (default 33)
      mediumPct,  // percentage of medium questions when pulling from bank (default 33)
      hardPct,    // percentage of hard questions when pulling from bank (default 34)
      targetType, // 'all' | 'department' | undefined
      department, // used when targetType === 'department'
    } = req.body;

    // Accept both targetGroup (correct) and groupId (legacy client bug)
    const targetGroup = _targetGroup || groupId || null;

    if (!title) {
      return res.status(400).json({ success: false, data: null, error: 'Title is required' });
    }

    let userIds = [...(Array.isArray(targetUsers) ? targetUsers : [])];

    // If targetType === 'all', fetch ALL employees in the company
    if (targetType === 'all') {
      try {
        const allUsersForCompany = await UserStore.getAllUsers({});
        const companyId = req.user.companyId || 'default';
        const employeeIds = allUsersForCompany
          .filter(u => u.role === 'employee' && (u.companyId || 'default') === companyId)
          .map(u => u.userId || u.id);
        userIds = [...new Set([...userIds, ...employeeIds])];
      } catch (e) { console.warn('[assessment] targetType=all resolution failed:', e.message); }
    }

    // If targetType === 'department', fetch employees matching the department.
    // Case/whitespace-insensitive — the client selector offers exactly the
    // department strings that exist on user records, but matching strictly
    // by === here previously meant a trailing space or casing drift (e.g.
    // "Engineering " vs "engineering") silently assigned zero employees
    // while the API still reported success.
    if (targetType === 'department' && department) {
      try {
        const allUsersForCompany = await UserStore.getAllUsers({});
        const companyId = req.user.companyId || 'default';
        const normDept = department.trim().toLowerCase();
        const deptEmployeeIds = allUsersForCompany
          .filter(u =>
            u.role === 'employee' &&
            (u.companyId || 'default') === companyId &&
            (u.department || '').trim().toLowerCase() === normDept
          )
          .map(u => u.userId || u.id);
        userIds = [...new Set([...userIds, ...deptEmployeeIds])];
      } catch (e) { console.warn('[assessment] targetType=department resolution failed:', e.message); }
    }

    // If group provided, fetch members directly from group.employeeIds
    if (targetGroup) {
      try {
        const { getGroups } = await import('../db/store.js');
        const allGroups = await getGroups();
        const groupObj = allGroups.find(g => g.id === targetGroup);
        if (groupObj) {
          userIds = [...new Set([...userIds, ...(groupObj.employeeIds || [])])];
        }
      } catch (e) { console.warn('[assessment] Group resolution failed:', e.message); }
    }

    userIds = [...new Set(userIds)];

    // A manager may only assess their own team. Enforced here, after every
    // target path (explicit targetUsers, targetType 'all'/'department',
    // targetGroup) has been resolved, so one check covers all of them —
    // previously there was no scoping at all and targetType:'all' let a
    // manager assess every employee in the company.
    if (req.user.role !== 'admin' && req.user.role !== 'superadmin') {
      const visible = await getVisibleEmployeeIds(req.user);
      const explicit = Array.isArray(targetUsers) ? targetUsers : [];
      // An explicitly named user outside the team is an error worth telling
      // the manager about, rather than silently dropping them.
      const rejected = explicit.filter(id => !visible.has(id));
      if (rejected.length > 0) {
        return res.status(403).json({
          success: false,
          data: null,
          error: `You can only assess employees on your own team (${rejected.length} selected user(s) are not).`,
        });
      }
      // The broad selectors legitimately mean "everyone I can reach", so
      // narrow them rather than failing.
      userIds = userIds.filter(id => visible.has(id));
    }

    // Batch-fetch all target users in ONE query instead of N individual queries
    const allUsers = await UserStore.getAllUsers({});
    const userMap = new Map(allUsers.map(u => [u.userId || u.id, u]));
    const validUsers = userIds.map(id => userMap.get(id)).filter(Boolean);

    // Generate per-employee assignments — parallel LLM calls via LLMQueue (concurrency-capped)
    const assignedAt = new Date().toISOString();

    // Bank-derived subset is picked ONCE per job role (not per employee) so
    // every employee sharing a job role gets the identical question set —
    // only the delivery ORDER is randomized per employee. Picking a fresh
    // subset per employee (the old behavior) was the root cause of employees
    // on the same role receiving different questions/counts.
    const bankSubsetByRole = new Map();
    async function getBankSubsetForRole(jobRole, companyId) {
      const key = `${jobRole}::${companyId}`;
      if (bankSubsetByRole.has(key)) return bankSubsetByRole.get(key);
      let result = null;
      try {
        // Use findExact (not findByName) so each role name is treated as
        // unique: "Telecom Analyst Junior" must never resolve to the
        // "Telecom Analyst" or "Senior Telecom Analyst" question bank.
        // Any single character/word difference = a completely different role.
        const roleForBank = await RoleLibrary.findExact(jobRole, companyId);
        const rawBank = roleForBank?.questionBank || [];
        const fullBank = rawBank.filter(q => q.locked === true || q.locked === 'true');
        if (fullBank.length > 0) {
          const pctEasy   = easyPct   != null ? Number(easyPct)   : 34;
          const pctMedium = mediumPct != null ? Number(mediumPct) : 33;
          // Absent questionCount ⇒ the whole approved bank (see the parameter
          // comment above). Only an explicit value caps it.
          const target    = questionCount != null
            ? Math.min(Number(questionCount) || fullBank.length, fullBank.length)
            : fullBank.length;
          const nEasy   = Math.round(target * pctEasy   / 100);
          const nMedium = Math.round(target * pctMedium / 100);
          const nHard   = target - nEasy - nMedium;
          const pickN = (diff, n) => shuffle(fullBank.filter(q => q.difficulty === diff)).slice(0, n);
          const picked = [...pickN('easy', nEasy), ...pickN('medium', nMedium), ...pickN('hard', Math.max(0, nHard))];
          if (picked.length > 0) {
            if (picked.length < target) {
              const usedIds = new Set(picked.map(q => q.id));
              const extras = shuffle(fullBank.filter(q => !usedIds.has(q.id)));
              result = [...picked, ...extras].slice(0, target);
            } else {
              result = picked.slice(0, target);
            }
          }
        }
      } catch (e) { console.warn('[assessment] Bank lookup failed:', e.message); }
      bankSubsetByRole.set(key, result);
      return result;
    }

    // Memoize per companyId+jobRole so assigning to many users in the same
    // company/role doesn't re-run RoleLibrary's full company scan once per
    // user (findByName → getByCompany does a fresh fetch every call).
    const roleMatchCache = new Map();
    const employeeAssignments = (await Promise.all(
      validUsers.map(async (user) => {
        const userId = user.userId || user.id;
        // JD resolution priority:
        // 1. Employee-specific JD override
        // 2. Role Library JD (matched by job role name)
        // 3. Employee skills alone
        let resolvedJD     = user.jobDescription || '';
        let resolvedSkills = user.jdSkills || [];
        if (!resolvedJD && user.jobRole) {
          try {
            const cacheKey = `${user.companyId || 'default'}|${user.jobRole.toLowerCase()}`;
            let roleMatch;
            if (roleMatchCache.has(cacheKey)) {
              roleMatch = roleMatchCache.get(cacheKey);
            } else {
              roleMatch = await RoleLibrary.findByName(user.jobRole, user.companyId || 'default');
              roleMatchCache.set(cacheKey, roleMatch);
            }
            if (roleMatch?.jobDescription) { resolvedJD = roleMatch.jobDescription; }
            if (!resolvedSkills.length && (roleMatch?.skills || []).length) { resolvedSkills = roleMatch.skills; }
          } catch {}
        }
        const roleMatchForUser = user.jobRole ? roleMatchCache.get(`${user.companyId || 'default'}|${user.jobRole.toLowerCase()}`) : null;

        // Bank-only priority: if role has any approved questions, use ONLY the
        // shared per-role subset (same content for everyone), reordered per employee.
        let questions = null;
        if (user.jobRole) {
          const sharedSubset = await getBankSubsetForRole(user.jobRole, user.companyId || 'default');
          if (sharedSubset) questions = shuffle(sharedSubset);
        }
        if (!questions) {
          // Reached only when the role has NO approved bank at all, so there
          // is no approved count to honour here — a modest generation default
          // is correct and unrelated to the "deliver the full approved bank"
          // rule that governs the bank path above.
          questions = await generateQuestionsFromJD({
            jobRole: user.jobRole || 'Employee',
            jobDescription: resolvedJD,
            jdSkills: resolvedSkills,
            questionCount: questionCount ?? DEFAULT_GENERATION_QUESTION_COUNT,
            questionTypes,
            // A role can carry deleted-question tombstones even with no
            // approved bank yet (admin drafted and pruned before approving).
            avoidQuestions: Array.isArray(roleMatchForUser?.deletedQuestions) ? roleMatchForUser.deletedQuestions : [],
            employeeSeed: `${userId}-${Date.now()}`,
          });
        }

        return {
          userId,
          userName: user.name,
          userEmail: user.email,
          jobRole: user.jobRole || '',
          questions,
          status: 'assigned',
          assignedAt,
          startedAt: null,
          attemptStartedAt: null,
          submittedAt: null,
        };
      })
    )).filter(Boolean);

    const newAssessment = {
      id: randomUUID(),
      title,
      targetGroup: targetGroup || null,
      targetUsers: userIds,
      employeeAssignments,
      // Store the count actually delivered, not the requested one — this field
      // is what the Job Library assignment-history panel displays, so an
      // undefined/stale value there misreports what employees received.
      questionCount: employeeAssignments[0]?.questions?.length ?? questionCount ?? 0,
      questionTypes: questionTypes?.length
        ? questionTypes
        : [...new Set((employeeAssignments[0]?.questions || []).map(q => q.type).filter(Boolean))],
      difficulty: difficulty || null,
      assessmentDate: assessmentDate || null,
      deadline: deadline || null,
      duration,
      assessmentType: req.body.assessmentType || 'Skill Assessment',
      settings: req.body.settings || { questionOrder: 'same', markingScheme: { easy: { correct: 1, wrong: 0 }, medium: { correct: 2, wrong: 0 }, hard: { correct: 3, wrong: 0 } }, passPercentage: 80, reattempts: 0, allowReattemptToBeatScore: false, timing: { type: 'timed', totalMinutes: ASSESSMENT_DURATION_MINUTES }, navigation: { forwardOnly: false }, results: { hideFromParticipants: false, revealOnSubmission: false, revealAfterEachQuestion: false, revealCorrectOption: false }, completion: { mandatory: false, markCompleteOnlyIfPassed: false, allowSubmitWithoutAnsweringAll: false } },
      createdBy: req.user.userId,
      companyId: req.user.companyId || null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      isActive: true,
    };

    const saved = await Assessments.create(newAssessment);
    res.status(201).json({ success: true, data: saved || newAssessment, error: null });
  } catch (e) {
    console.error('[POST /api/assessments]', e);
    res.status(500).json({ success: false, data: null, error: 'Failed to create assessment' });
  }
});

/**
 * POST /api/assessments/manual
 * Create assessment with pre-built questions — no LLM generation.
 * Body: { title, targetUsers, questionCount, assessmentDate, duration, deadline, questions }
 *   questions: flat array (same for all users) OR array of arrays (per-user, index-aligned with targetUsers)
 */
router.post('/manual', authenticate, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const {
      title,
      targetUsers = [],
      questionCount,
      assessmentDate,
      deadline,
      duration = ASSESSMENT_DURATION_MINUTES,
      questions: rawQuestions = [],
    } = req.body;

    if (!title) {
      return res.status(400).json({ success: false, data: null, error: 'Title is required' });
    }

    if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
      return res.status(400).json({ success: false, data: null, error: 'questions array is required and must not be empty' });
    }

    const userIds = [...new Set(Array.isArray(targetUsers) ? targetUsers : [])];

    // Same team-scoping rule as POST / — a manager may only assign a manual
    // assessment to their own team.
    if (req.user.role !== 'admin' && req.user.role !== 'superadmin') {
      const visible = await getVisibleEmployeeIds(req.user);
      const rejected = userIds.filter(id => !visible.has(id));
      if (rejected.length > 0) {
        return res.status(403).json({
          success: false,
          data: null,
          error: `You can only assign assessments to employees on your own team (${rejected.length} selected user(s) are not).`,
        });
      }
    }

    // Determine if questions is an array-of-arrays (per-user) or flat (shared)
    const isPerUser = Array.isArray(rawQuestions[0]);

    // Batch-fetch all target users
    const allUsers = await UserStore.getAllUsers({});
    const userMap = new Map(allUsers.map(u => [u.userId || u.id, u]));
    const validUsers = userIds.map(id => userMap.get(id)).filter(Boolean);

    const assignedAt = new Date().toISOString();
    const employeeAssignments = validUsers.map((user, idx) => {
      const userId = user.userId || user.id;
      const questions = isPerUser
        ? (Array.isArray(rawQuestions[idx]) ? rawQuestions[idx] : rawQuestions[0])
        : rawQuestions;

      return {
        userId,
        userName: user.name,
        userEmail: user.email,
        jobRole: user.jobRole || '',
        questions,
        status: 'assigned',
        assignedAt,
        startedAt: null,
        submittedAt: null,
      };
    });

    const resolvedQuestionCount = questionCount || (isPerUser ? (rawQuestions[0]?.length || 0) : rawQuestions.length);

    const newAssessment = {
      id: randomUUID(),
      title,
      targetGroup: null,
      targetUsers: userIds,
      employeeAssignments,
      questionCount: resolvedQuestionCount,
      questionTypes: [...new Set((isPerUser ? rawQuestions[0] : rawQuestions).map(q => q.type).filter(Boolean))],
      difficulty: null,
      assessmentDate: assessmentDate || null,
      deadline: deadline || null,
      duration,
      assessmentType: req.body.assessmentType || 'Skill Assessment',
      settings: req.body.settings || { questionOrder: 'same', markingScheme: { easy: { correct: 1, wrong: 0 }, medium: { correct: 2, wrong: 0 }, hard: { correct: 3, wrong: 0 } }, passPercentage: 80, reattempts: 0, allowReattemptToBeatScore: false, timing: { type: 'timed', totalMinutes: ASSESSMENT_DURATION_MINUTES }, navigation: { forwardOnly: false }, results: { hideFromParticipants: false, revealOnSubmission: false, revealAfterEachQuestion: false, revealCorrectOption: false }, completion: { mandatory: false, markCompleteOnlyIfPassed: false, allowSubmitWithoutAnsweringAll: false } },
      createdBy: req.user.userId,
      companyId: req.user.companyId || null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      isActive: true,
      isManual: true,
      // The client-side wizard's Step 3 already gates this call behind an
      // explicit "✓ Approve & Assign" confirmation click (a static review
      // summary is shown first, purely local UI state, no API call) — by the
      // time this route runs, the admin has already approved. Persisted here
      // so it's a real, queryable audit field (and GET /my's employee
      // visibility gate below is defensive against any future caller of this
      // route that doesn't go through that confirm step), not because manual
      // assessments have a separate draft-then-approve lifecycle today.
      status: 'approved',
      approvedBy: req.user.userId,
      approvedAt: new Date().toISOString(),
    };

    const saved = await Assessments.create(newAssessment);
    res.status(201).json({ success: true, data: saved || newAssessment, error: null });
  } catch (e) {
    console.error('[POST /api/assessments/manual]', e);
    res.status(500).json({ success: false, data: null, error: 'Failed to create assessment' });
  }
});

/**
 * POST /api/assessments/parse-questionnaire
 * Parse an uploaded XLSX questionnaire file into questions array
 */
router.post('/parse-questionnaire', authenticate, requireRole('admin', 'manager'), upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, data: null, error: 'No file uploaded' });
    const { default: XLSX } = await import('xlsx');
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    const questions = rows.map(row => {
      const get = (...keys) => keys.map(k => row[k] || row[k.toLowerCase()] || row[k.toUpperCase()] || '').find(Boolean) || '';
      const ans = (get('Correct Answer', 'Answer', 'Correct') || 'A').replace(/[^A-D]/gi, '').toUpperCase() || 'A';
      const diff = get('Difficulty', 'difficulty').toLowerCase();
      return {
        type: 'mcq',
        question: get('Question', 'question') || '',
        options: [
          'A) ' + get('Option A', 'OptionA', 'A'),
          'B) ' + get('Option B', 'OptionB', 'B'),
          'C) ' + get('Option C', 'OptionC', 'C'),
          'D) ' + get('Option D', 'OptionD', 'D'),
        ],
        answer: ans,
        difficulty: ['easy', 'medium', 'hard'].includes(diff) ? diff : 'medium',
        skillArea: get('Category', 'Skill Area', 'SkillArea', 'category') || '',
        explanation: get('Explanation', 'explanation') || '',
      };
    }).filter(q => q.question);
    res.json({ success: true, data: { questions, count: questions.length }, error: null });
  } catch (e) {
    console.error('[POST /api/assessments/parse-questionnaire]', e);
    res.status(500).json({ success: false, data: null, error: 'Failed to parse questionnaire' });
  }
});

// ── Report downloads: the layout/data code lives in services/reports/* ─────────
const MIME = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  zip: 'application/zip',
};
function sendDownload(res, buf, ext, filename) {
  res.setHeader('Content-Type', MIME[ext]);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.${ext}"`);
  return res.send(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
}
const isCompletedRow = (r) => r.status === REPORT_STATUS.COMPLETED;

/**
 * GET /api/assessments/:id/export-reports
 * Export employee reports for ONE assessment — XLSX / PDF / DOCX / ZIP.
 *   mode=consolidated (default): one workbook/report for everyone assigned
 *   mode=individual + userId:     that employee's own full report
 * Manager sees only their group employees; admin sees all.
 */
router.get('/:id/export-reports', authenticate, requireRole('admin', 'manager'), requirePermission('reports.export'), async (req, res) => {
  try {
    const { id } = req.params;
    const format  = (req.query.format || 'xlsx').toLowerCase();
    const mode    = (req.query.mode   || 'consolidated').toLowerCase();
    const targetUserId = req.query.userId || null;

    const assessment = await Assessments.getById(id);
    if (!assessment) return res.status(404).json({ success: false, data: null, error: 'Assessment not found' });
    if (!canAccessAssessment(req.user, assessment)) return res.status(403).json({ success: false, data: null, error: 'Access denied' });

    const allReports  = await Reports.getAll();
    let assignments   = assessment.employeeAssignments || [];

    // Non-admins: restrict to their own team. Applies whenever the caller isn't
    // admin (not only when the active view is "manager") and unions Groups with
    // the durable manager_id path via getVisibleEmployeeIds.
    if (req.user.role !== 'admin' && req.user.role !== 'superadmin') {
      try {
        const memberIds = await getVisibleEmployeeIds(req.user);
        if (memberIds.size > 0) assignments = assignments.filter(ea => memberIds.has(ea.userId));
        else assignments = [];
      } catch {}
    }

    // Filter by specific userId if provided (for per-employee download)
    const filteredAssignments = targetUserId
      ? assignments.filter(ea => ea.userId === targetUserId)
      : assignments;

    if (filteredAssignments.length === 0) {
      return res.status(404).json({ success: false, data: null, error: 'No employee assignments found for this assessment' });
    }

    const { rows, summary } = await loadAssessmentRows({
      assessment, assignments: filteredAssignments, reports: allReports, companyId: req.user.companyId,
    });

    const filename = `${safeFilename(assessment.title, 'Assessment')}-Reports`;
    const individual = mode === 'individual' && rows.length === 1 ? rows[0] : null;

    try {
      if (format === 'xlsx') {
        const buf = individual ? buildIndividualWorkbook({ row: individual }) : buildAssessmentWorkbook({ rows, summary });
        return sendDownload(res, buf, 'xlsx', filename);
      }
      if (format === 'pdf') {
        const buf = individual ? await buildIndividualPdf({ row: individual }) : await buildConsolidatedPdf({ rows, summary });
        return sendDownload(res, buf, 'pdf', filename);
      }
      if (format === 'docx') {
        const buf = individual ? await buildIndividualDocx({ row: individual }) : await buildConsolidatedDocx({ rows, summary });
        return sendDownload(res, buf, 'docx', filename);
      }
      if (format === 'zip') {
        // Bundle: the results workbook plus one individual report per completed employee.
        const AdmZip = (await import('adm-zip')).default;
        const zip = new AdmZip();
        zip.addFile('Results.xlsx', buildAssessmentWorkbook({ rows, summary }));
        const subFormat = (req.query.subformat || 'pdf').toLowerCase() === 'docx' ? 'docx' : 'pdf';
        const used = new Set();
        for (const r of rows.filter(isCompletedRow)) {
          try {
            const fileBuffer = subFormat === 'docx' ? await buildIndividualDocx({ row: r }) : await buildIndividualPdf({ row: r });
            let base = safeFilename([r.name, r.employeeId].filter(Boolean).join(' - '), `employee-${r.userId}`);
            while (used.has(base.toLowerCase())) base += '_';
            used.add(base.toLowerCase());
            zip.addFile(`${base}.${subFormat}`, fileBuffer);
          } catch (e) { console.warn('[export-reports ZIP] skipped one employee:', e.message); }
        }
        return sendDownload(res, zip.toBuffer(), 'zip', filename);
      }
    } catch (e) {
      console.error(`[export-reports ${format}]`, e);
      return res.status(500).json({ success: false, data: null, error: `${format.toUpperCase()} export failed: ` + e.message });
    }

    res.status(400).json({ success: false, data: null, error: `Unsupported format: ${format}. Use xlsx, pdf, docx, or zip.` });
  } catch (e) {
    console.error('[GET /api/assessments/:id/export-reports]', e);
    res.status(500).json({ success: false, data: null, error: 'Failed to export reports' });
  }
});

/**
 * GET /api/assessments/:id/reports/:userId/download
 * Download a single employee's report (admin/manager/the employee themselves)
 */
router.get('/:id/reports/:userId/download', authenticate, async (req, res) => {
  try {
    const { id, userId } = req.params;
    const format = (req.query.format || 'pdf').toLowerCase();
    // Permission-gated rather than a hardcoded role list, so an admin can
    // revoke/grant this per-user — but self-download must never be gated,
    // an employee can always fetch their own report regardless of permissions.
    const isPrivileged = getEffectivePermissions(req.user).has('reports.download');
    const isSelf = req.user.userId === userId;

    if (!isPrivileged && !isSelf) {
      return res.status(403).json({ success: false, data: null, error: 'Access denied' });
    }

    const assessment = await Assessments.getById(id);
    if (!assessment) return res.status(404).json({ success: false, data: null, error: 'Assessment not found' });

    // Tenant scoping: privileged users may only download reports within their own company.
    // ('default' company stays open for single-tenant installs, and superadmin is global.)
    if (isPrivileged && !isSelf && req.user.role !== 'superadmin') {
      const actorCompany = req.user.companyId || 'default';
      const assessmentCompany = assessment.companyId || 'default';
      if (actorCompany !== 'default' && actorCompany !== assessmentCompany) {
        return res.status(403).json({ success: false, data: null, error: 'Access denied' });
      }
    }

    const ea = assessment.employeeAssignments?.find(a => a.userId === userId);
    if (!ea) return res.status(404).json({ success: false, data: null, error: 'Employee not assigned to this assessment' });

    if (ea.status !== 'submitted') {
      return res.status(404).json({ success: false, data: null, error: 'Assessment not completed yet' });
    }

    const allReports = await Reports.getAll();
    const { rows } = await loadAssessmentRows({ assessment, assignments: [ea], reports: allReports, companyId: req.user.companyId });
    const row = rows[0];
    const safeTitle = safeFilename(`${row.name}-${assessment.title || 'Report'}`, 'Report');

    try {
      if (format === 'pdf') return sendDownload(res, await buildIndividualPdf({ row }), 'pdf', safeTitle);
      if (format === 'docx') return sendDownload(res, await buildIndividualDocx({ row }), 'docx', safeTitle);
      // XLSX — individual workbook (Summary, Skills, Question Review)
      return sendDownload(res, buildIndividualWorkbook({ row }), 'xlsx', safeTitle);
    } catch (e) {
      return res.status(500).json({ success: false, data: null, error: `${format.toUpperCase()} generation failed: ` + e.message });
    }
  } catch (e) {
    console.error('[GET /api/assessments/:id/reports/:userId/download]', e);
    res.status(500).json({ success: false, data: null, error: 'Failed to download report' });
  }
});

/**
 * POST /api/assessments/generate-from-jd
 * Preview: generate questions from a specific employee's JD (no assessment saved)
 */
router.post('/generate-from-jd', authenticate, requireRole('admin', 'manager'), llmLimiter, async (req, res) => {
  try {
    const { userId, jobRole, jobDescription, questionCount = 5, questionTypes = ['mcq'] } = req.body;

    let resolvedRole = jobRole;
    let resolvedJD = jobDescription;

    if (userId) {
      const user = await UserStore.getUserById(userId);
      if (user) {
        resolvedRole = resolvedRole || user.jobRole || 'Employee';
        resolvedJD = resolvedJD || user.jobDescription || '';
      }
    }

    const questions = await generateQuestionsFromJD({
      jobRole: resolvedRole || 'Employee',
      jobDescription: resolvedJD || '',
      questionCount,
      questionTypes,
      employeeSeed: `preview-${Date.now()}`,
    });

    res.json({ success: true, data: questions, error: null });
  } catch (e) {
    console.error('[POST /api/assessments/generate-from-jd]', e);
    res.status(500).json({ success: false, data: null, error: 'Failed to generate questions' });
  }
});

/**
 * GET /api/assessments/my
 * Employee: get their own assessments with their specific questions
 */
router.get('/my', authenticate, async (req, res) => {
  try {
    let assessments = await Assessments.getAll() || [];
    const now = new Date();

    // A deleted assignment (tombstone) is never listed, even if stale data
    // still mentions the employee.
    const findMine = (list) => list.filter(a =>
      !isRemovedFromAssessment(a, req.user.userId) && (
        a.employeeAssignments?.some(ea => ea.userId === req.user.userId) ||
        a.targetUsers?.includes(req.user.userId)
      )
    );
    let mine = findMine(assessments);

    // Self-healing: the only two places an employee ever gets an assessment
    // are creation-time (autoAssignPreAssessment) and an admin manually
    // clicking Approve in the Job Library — there is no scheduled or
    // retroactive job that revisits this later. So an employee whose role
    // was approved AFTER their account existed (bulk-imported before
    // approval, jobRole edited afterward, or the role simply wasn't ready
    // yet when they were created) stays permanently stuck with nothing
    // unless someone happens to notice. Check on every load instead: if
    // this employee's current job role has an approved Job Library bank
    // and they aren't attached to any assessment for that role yet, assign
    // it now.
    try {
      const user = await UserStore.getUserById(req.user.userId);
      if (user?.jobRole) {
        // Use findExact (not findByName) — an employee whose job role is
        // "Telecom Analyst" must NOT get auto-assigned into the assessment
        // bank of "Telecom Analyst Junior" just because the names share words.
        const roleMatch = await RoleLibrary.findExact(user.jobRole, user.companyId || 'default');
        if (roleMatch) {
          // With re-approval versioning (roles.js handleLockAssessment), a
          // role can have more than one assessment record: old ones the
          // employee may have engaged with (isActive:false, left untouched
          // as history) plus the current live one. Picking "whichever the
          // store returns first" here — the old behavior — could pin an
          // employee to a superseded version forever, since a truthy
          // existingForRole always skipped the auto-assign-onto-the-new-one
          // branch below. Prefer: (1) whatever they've actually started or
          // submitted, since that's their real in-progress/completed
          // attempt and must never be silently swapped out from under them;
          // else (2) the currently active assessment for the role; else
          // (3) whatever exists, so a role with only historical (inactive)
          // assessments still resolves to something rather than nothing.
          const roleAssessments = mine.filter(a => a.fromRoleId === roleMatch.id);
          const engagedForRole = roleAssessments.find(a => {
            const ea = a.employeeAssignments?.find(x => x.userId === req.user.userId);
            return ea && (ea.status === 'submitted' || ea.status === 'in_progress' || ea.startedAt);
          });
          const existingForRole = engagedForRole
            || roleAssessments.find(a => a.isActive !== false)
            || roleAssessments[0];
          // Only sitting on a SUPERSEDED assessment they never started —
          // e.g. the role was re-approved with a new JD/bank after they were
          // originally assigned, and they weren't swept into the new one's
          // roster (a re-approval only re-resolves employees matching the
          // role AT approval time). Treat this the same as "not assigned at
          // all": autoAssignPreAssessment resolves and joins the currently
          // ACTIVE assessment for the role (it already filters on
          // a.isActive), which is exactly the migration this needs — with
          // zero effect on the old record, still sitting there untouched
          // for its own history.
          const staleUnstarted = existingForRole && existingForRole.isActive === false && !engagedForRole;
          if (!existingForRole || staleUnstarted) {
            // Not on any CURRENT assessment for this role — assign/join one now.
            const { autoAssignPreAssessment } = await import('../services/AssessmentAutoAssign.js');
            await autoAssignPreAssessment(user);
            assessments = await Assessments.getAll() || [];
            mine = findMine(assessments);
          } else {
            // Already on the roster — check for two independent, historical
            // data gaps and backfill both in one write if either applies.
            const patch = {};
            if (!existingForRole.questionBankVersionId) {
              // Predates the role's approval and was never backfilled with a
              // version link (the exact bug that left an approved role's
              // employees with a listed-but-empty assessment) —
              // resolveEmployeeQuestions can't find real questions without it.
              const approvedVersion = await QuestionBankVersions.getApproved(roleMatch.id);
              if (approvedVersion) patch.questionBankVersionId = approvedVersion.id;
            }
            // Title still reflects whichever employee's raw typed job title
            // first created this shared assessment (e.g. "Process
            // Associate-AMI", a fuzzy match onto the "Process Associate"
            // role) instead of the role's own canonical name — confusing
            // for every OTHER employee who plainly, exactly matches this
            // same role and sees a title that doesn't look like their job.
            const canonicalTitle = `Pre-Assessment: ${roleMatch.roleName}`;
            if (existingForRole.title !== canonicalTitle && /^Pre-Assessment: /.test(existingForRole.title || '')) {
              patch.title = canonicalTitle;
            }
            if (Object.keys(patch).length > 0) {
              patch.updatedAt = new Date().toISOString();
              await Assessments.update(existingForRole.id, patch);
              assessments = await Assessments.getAll() || [];
              mine = findMine(assessments);
            }
          }
        }
      }
    } catch (e) {
      console.warn('[assessments GET mine] self-heal auto-assign failed:', e.message);
    }

    // Drop superseded assessments the employee never engaged with — after a
    // role is re-approved with a new bank, the self-heal above joins them
    // onto the new active one, but the old (now isActive:false) roster entry
    // is deliberately left in place for history. If they never started it,
    // showing it here would just be a confusing duplicate "Pre-Assessment:
    // <role>" entry sitting next to the real, current one. An inactive
    // assessment they DID start/submit stays fully visible — that's their
    // legitimate result history and must never disappear.
    mine = mine.filter(a => {
      if (a.isActive !== false) return true;
      const ea = a.employeeAssignments?.find(x => x.userId === req.user.userId);
      return ea && (ea.status === 'submitted' || ea.status === 'in_progress' || ea.startedAt);
    });

    // A manual assessment carries an explicit status ('approved' today —
    // the client only ever creates one already-approved, see POST /manual).
    // Any row with a status field set to something other than 'approved'
    // (e.g. a future draft-saving caller) must never reach an employee.
    // Non-manual assessments and legacy manual rows predating this field
    // have no `status` at all — undefined is treated as visible, so nothing
    // existing is hidden by this gate.
    mine = mine.filter(a => !a.isManual || !a.status || a.status === 'approved');

    // ?light=1 (dashboards/analytics): same rows, but no question text — the
    // exam page (which needs the questions) calls /my without it.
    const lightMy = req.query?.light === '1';
    // One lookup of this employee's version rows instead of one per assessment
    // (was 2 sequential queries per assessment: window + question order).
    const eaaByAssessment = new Map();
    if (mine.some(a => a.questionBankVersionId)) {
      try {
        for (const r of await EmployeeAssessmentAssignments.getByUser(req.user.userId)) eaaByAssessment.set(r.assessment_id, r);
      } catch (_) { /* same as before: window falls back to roster/shared dates */ }
    }

    const myAssessments = await Promise.all(mine.map(async (a) => {
      const myAssignment = a.employeeAssignments?.find(ea => ea.userId === req.user.userId);

      // Per-employee window (see resolveWindow): an employee added or
      // reassigned later has their own start and end, which win over the
      // assessment's shared dates. A 'relative' scheduling policy's
      // per-employee due_at still applies as before. Legacy/manual
      // assessments have no employee_assessment_assignments row, so only
      // the roster entry and the shared dates are consulted there.
      const eaaForWindow = a.questionBankVersionId ? (eaaByAssessment.get(a.id) || null) : null;
      const win = resolveWindow(a, myAssignment, eaaForWindow);
      const resolvedDeadline = win.dueAt;
      const assessmentDate = win.startAt ? new Date(win.startAt) : null;
      const deadline = resolvedDeadline ? new Date(resolvedDeadline) : null;

      const isVisible = !assessmentDate || now >= assessmentDate;
      const isExpired = deadline ? now > deadline : false;

      const assignmentStatus = myAssignment?.status || 'assigned';

      // Resolve questions: assessments approved via the versioned Role Library
      // flow (Issues 1/2/7/8/9) store no question text on employeeAssignments —
      // only a roster entry. The frozen bank + this employee's shuffle order
      // live in employee_assessment_assignments / question_bank_versions and
      // are resolved here, at delivery time, never regenerated.
      // Legacy/ad-hoc assessments (POST /api/assessments) still embed
      // `questions` directly on the assignment — read straight through for
      // backward compatibility.
      let questions = null;
      if (isVisible && myAssignment && !lightMy) {
        ({ questions } = await resolveEmployeeQuestions(a, myAssignment, req.user.userId, a.questionBankVersionId ? eaaForWindow : undefined));
      }

      return {
        id: a.id,
        title: a.title,
        assessmentDate: a.assessmentDate,
        deadline: resolvedDeadline,
        duration: normalizeDuration(a.duration),
        status: isExpired && assignmentStatus !== 'submitted' ? 'expired' : assignmentStatus,
        questions,
        assignedAt: myAssignment?.assignedAt || a.createdAt,
        submittedAt: myAssignment?.submittedAt || null,
        jobRole: myAssignment?.jobRole || '',
        isVisible,
        isExpired,
        attemptStartedAt: myAssignment?.attemptStartedAt || null,
        draftAnswers: myAssignment?.draftAnswers || null,
        settings: a.settings || null,
        scoring: assignmentStatus === 'submitted' ? myAssignment?.scoring : null,
      };
    }));

    res.json({ success: true, data: myAssessments, error: null });
  } catch (e) {
    console.error('[assessments GET mine]', e.message);
    res.status(500).json({ success: false, data: null, error: 'Failed to load assessments' });
  }
});

/**
 * GET /api/assessments/reports/all
 * Admin/Manager: all reports
 * NOTE: must be defined BEFORE /:id to avoid route conflict
 */
router.get('/reports/all', authenticate, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const reports = await Reports.getAll();
    const companyId = req.user?.companyId || 'default';

    const UserStore = (await import('../services/UserStore.js')).default;
    const allUsers = await UserStore.getAllUsers({});
    const companyUserIds = new Set(
      allUsers
        .filter(u => (u.companyId || 'default') === companyId)
        .map(u => u.userId || u.id)
    );

    const isAdminReq = req.user.role === 'admin' || req.user.role === 'superadmin';
    let allowedIds = (companyId === 'default' && isAdminReq) ? null : companyUserIds;

    // Manager: restrict to their own team. This used to consider Groups ONLY,
    // so every employee linked through the durable manager_id path (the Assign
    // Manager dropdown, individual creation, bulk import) was invisible here —
    // the direct cause of "the manager can't see their candidate's details".
    // getVisibleEmployeeIds unions both mechanisms. Also: this used to gate on
    // req.user.role === 'manager' (the current X-Active-Role view), so an
    // access-grant manager viewing as "employee" fell through to the
    // companyId==='default' null-allowedIds branch above and saw EVERY
    // company's reports, unrestricted — gate on capability instead.
    if (!isAdminReq) {
      const myEmpIds = await getVisibleEmployeeIds(req.user);
      allowedIds = companyId === 'default'
        ? myEmpIds
        : new Set([...myEmpIds].filter(id => companyUserIds.has(id)));
    }

    const filteredReports = allowedIds === null
      ? reports
      : reports.filter(r => allowedIds.has(r.userId || r.user_id || r.submittedBy));

    // Fill in what older reports never saved (staff ID, department, assigned and
    // due dates) from live records so the Reports table and its downloads match.
    const userById = new Map(allUsers.map(u => [u.userId || u.id, u]));
    await ensureUsers(userById, filteredReports.map(r => r.userId || r.user_id || r.submittedBy));
    // Cache the PROMISE (not the result): with the old result-cache, every
    // report with missing dates started its own getById before the first one
    // resolved - thousands of concurrent whole-table/row reads (and in file
    // mode thousands of full JSON parses, which exhausted the heap). Seed from
    // the (cached) assessments list so most lookups need no query at all.
    const assessmentCache = new Map();
    if (filteredReports.some(r => r.assessmentId && (!r.assignedAt || !r.dueAt))) {
      try { for (const a of (await Assessments.getAll()) || []) assessmentCache.set(a.id, Promise.resolve(a)); } catch (_) { /* fall back to per-id lookups */ }
    }
    const getAssessmentCached = (aid) => {
      if (!assessmentCache.has(aid)) assessmentCache.set(aid, Assessments.getById(aid).catch(() => null));
      return assessmentCache.get(aid);
    };
    const fullReports = req.query?.full === '1';
    const enriched = await Promise.all(filteredReports.map(async (r) => {
      const uid = r.userId || r.user_id || r.submittedBy;
      const u = userById.get(uid);
      let assignedAt = r.assignedAt || null;
      let dueAt = r.dueAt || null;
      if ((!assignedAt || !dueAt) && r.assessmentId) {
        const a = await getAssessmentCached(r.assessmentId);
        const ea = a?.employeeAssignments?.find(e => e.userId === uid);
        if (a) { assignedAt = assignedAt || ea?.assignedAt || null; dueAt = dueAt || resolveWindow(a, ea, null).dueAt || null; }
      }
      // Light by default: per-question arrays (questions/responses/breakdown)
      // are the bulk of each report and no list page reads them. ?full=1 keeps
      // the old payload for any external consumer.
      return {
        ...(fullReports ? r : toListReport(r)),
        staffId: r.employeeId || u?.employeeId || '',
        // Live user record first, saved snapshot as fallback, so no row loses its email.
        email: u?.email || r.email || r.userEmail || '',
        department: r.department || u?.department || '',
        assignedAt,
        dueAt,
        deadline: r.deadline || dueAt,
        startedAtResolved: r.attemptStartUnknown ? null : (r.attemptStartedAt || null),
      };
    }));

    // includePending=1 (the Reports page): also list employees who were assigned
    // but have not submitted, scoped to the same visible employees, with no score.
    if (req.query?.includePending === '1') {
      try {
        const assessments = ((await Assessments.getAll()) || []).filter(x => companyId === 'default' || (x.companyId || 'default') === companyId);
        const pendingRows = await loadPendingRows({ assessments, allowedIds, companyId: req.user?.companyId });
        const RAW = { 'Not started': 'assigned', 'In progress': 'in_progress', Overdue: 'overdue' };
        for (const p of pendingRows) {
          enriched.push({
            id: `pending-${p.assessmentId}-${p.userId}`, pending: true, userId: p.userId, userName: p.name, employeeName: p.name,
            email: p.email, jobRole: p.jobRole, department: p.department, staffId: p.employeeId,
            assessmentId: p.assessmentId, assessmentTitle: p.assessmentTitle, status: RAW[p.status] || 'assigned',
            score: null, assignedAt: p.assignedAt || null, dueAt: p.dueAt || null, deadline: p.dueAt || null,
            submittedAt: null, startedAtResolved: p.startedAt || null,
          });
        }
      } catch (e) { console.warn('[reports/all] pending rows skipped:', e.message); }
    }

    const deduplicated = deduplicateAssessmentRows(enriched);
    res.json({ success: true, data: deduplicated, error: null });
  } catch (e) {
    console.error('[assessments/:id/report]', e.message);
    res.status(500).json({ success: false, data: null, error: 'Failed to load reports' });
  }
});

/**
 * GET /api/assessments/export-all-reports
 * Download ALL assessment reports for this company/manager (one row per
 * submission) as XLSX, PDF or Word (format=xlsx|pdf|doc|docx).
 */
router.get('/export-all-reports', authenticate, requirePermission('reports.export'), async (req, res) => {
  try {
    const companyId = req.user?.companyId || 'default';
    const role = req.user.role;
    const allReports = await Reports.getAll();

    let reports;
    let scopeIds = null; // null = everyone in the company (admin); otherwise the caller's visible employees
    const isAdminExport = role === 'admin' || role === 'superadmin';
    // Gate on capability, not the raw current view — an access-grant manager
    // browsing in the employee view still gets their team's export here,
    // matching the identical fix applied to /reports/all above. Also
    // switched from Groups-only to getVisibleEmployeeIds (Groups union the
    // durable manager_id path).
    if (!isAdminExport && canActAsManager(req.user)) {
      const allowedIds = await getVisibleEmployeeIds(req.user);
      scopeIds = allowedIds;
      reports = allReports.filter(r => allowedIds.has(r.userId || r.user_id || r.submittedBy));
    } else if (!isAdminExport) {
      // Genuine employee (no manager capability): only their own reports
      scopeIds = new Set([req.user.userId]);
      reports = allReports.filter(r => (r.userId || r.user_id) === req.user.userId);
    } else {
      // admin / superadmin: filter by company
      if (companyId !== 'default') {
        const allUsers = await UserStore.getAllUsers({});
        const companyUserIds = new Set(
          allUsers.filter(u => (u.companyId || 'default') === companyId).map(u => u.userId || u.id)
        );
        scopeIds = companyUserIds;
        reports = allReports.filter(r => companyUserIds.has(r.userId || r.user_id || r.submittedBy));
      } else {
        reports = allReports;
      }
    }

    const format = (req.query.format || 'xlsx').toLowerCase();
    const { rows: doneRows } = await loadSubmissionRows({ reports, companyId: req.user?.companyId });
    // Assigned-but-not-submitted employees (not started / in progress / overdue)
    // appear too, status-marked with blank score and rating, scoped like the
    // submitted rows. Pass includePending=0 for the old completed-only file.
    let rows = doneRows;
    if (req.query.includePending !== '0') {
      try {
        const assessments = ((await Assessments.getAll()) || [])
          .filter(a => companyId === 'default' || (a.companyId || 'default') === companyId);
        const pendingRows = await loadPendingRows({ assessments, allowedIds: scopeIds, companyId: req.user?.companyId });
        rows = deduplicateAssessmentRows([...doneRows, ...pendingRows]);
      } catch (e) { console.warn('[export-all-reports] pending rows skipped:', e.message); }
    } else {
      rows = deduplicateAssessmentRows(doneRows);
    }
    const summary = {
      ...buildSummary(rows, {}, null),
      title: 'All Assessment Reports',
      company: rows.find(r => r.companyName)?.companyName || '',
      multi: { assessments: new Set(rows.map(r => r.assessmentId || r.assessmentTitle)).size },
    };

    try {
      if (format === 'pdf') return sendDownload(res, await buildConsolidatedPdf({ rows, summary }), 'pdf', 'All-Assessment-Reports');
      if (format === 'doc' || format === 'docx') return sendDownload(res, await buildConsolidatedDocx({ rows, summary }), 'docx', 'All-Assessment-Reports');
      return sendDownload(res, buildAllReportsWorkbook({ rows, summary }), 'xlsx', 'All-Assessment-Reports');
    } catch (e) {
      console.error('[export-all-reports build]', e);
      return res.status(500).json({ success: false, error: 'Failed to build the report file' });
    }
  } catch (e) {
    console.error('[export-all-reports]', e);
    res.status(500).json({ success: false, error: 'Failed to export reports' });
  }
});

/**
 * POST /api/assessments/export-filtered-reports
 * Exports EXACTLY the rows/columns the client currently has filtered & sorted —
 * guarantees the downloaded file matches the on-screen table 1:1 (no server-side
 * re-filtering, no drift, no duplicate/missing rows).
 * Body: { format: 'xlsx'|'pdf'|'doc', title, headers: string[], rows: any[][], filterSummary? }
 */
router.post('/export-filtered-reports', authenticate, requirePermission('reports.export'), async (req, res) => {
  try {
    const { format = 'xlsx', title, headers, rows, filterSummary } = req.body || {};
    if (!Array.isArray(headers) || !headers.length) return res.status(400).json({ success: false, error: 'headers array required' });
    if (!Array.isArray(rows)) return res.status(400).json({ success: false, error: 'rows array required' });

    // De-duplicate rows (defensive — guarantees "no duplicate rows" even if caller sends dupes)
    const seen = new Set();
    const uniqueRows = rows.filter((r) => {
      const key = JSON.stringify(r);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const safeTitle = (title || 'Training Reports').slice(0, 200);
    const metaLine = `Generated ${new Date().toLocaleString('en-GB', { timeZone: process.env.REPORT_TIMEZONE || 'Asia/Kolkata' })}  |  Total records: ${uniqueRows.length}${filterSummary ? `  |  Filters: ${filterSummary}` : ''}`;
    const fmt = String(format).toLowerCase();
    const fileBase = safeTitle.replace(/[^a-zA-Z0-9-_ ]/g, '').trim().replace(/\s+/g, '-') || 'Training-Reports';

    if (fmt === 'pdf') return sendDownload(res, await buildTablePdf({ title: safeTitle, metaLine, headers, rows: uniqueRows }), 'pdf', fileBase);
    if (fmt === 'doc' || fmt === 'docx') return sendDownload(res, await buildTableDocx({ title: safeTitle, metaLine, headers, rows: uniqueRows }), 'docx', fileBase);
    return sendDownload(res, buildTableWorkbook({ headers, rows: uniqueRows }), 'xlsx', fileBase);
  } catch (e) {
    console.error('[export-filtered-reports]', e);
    res.status(500).json({ success: false, error: 'Failed to export reports' });
  }
});

/**
 * POST /api/assessments/generate (legacy compat — module-session knowledge quiz)
 *
 * This is a lightweight per-session comprehension check, not a proctored
 * assessment — it previously ran through generateQuestionsFromJD, the heavy
 * JD-source-grounded pipeline (chunking, up to 5 sequential LLM attempts per
 * chunk, dedup/anti-generic filtering, template padding) built for real
 * hiring assessments. That pipeline is what made "Take Knowledge Quiz" feel
 * slow: several sequential round-trips before a fresh module session ever
 * showed a question, with a `Date.now()`-based seed that also defeated any
 * caching. A single fast generation + a stable cache key (this session's
 * content never changes) fixes both the latency and the wasted repeat calls
 * across employees taking the same session.
 */
router.post('/generate', authenticate, llmLimiter, requirePermission('assessments.generate'), async (req, res) => {
  try {
    const { moduleTitle, moduleDescription, skills, numQuestions, questionTypes, sessionTitle, sessionTopics, sessionKeyPoints } = req.body;
    const topics = Array.isArray(sessionTopics) && sessionTopics.length > 0 ? sessionTopics : skills;

    // `questionTypes` was previously not destructured at all, so the mix the
    // client sent was silently discarded. Derive the ratio from it when
    // supplied, otherwise use the platform's Knowledge Quiz mix (7/2/1).
    let mix = QUIZ_MIX;
    if (Array.isArray(questionTypes) && questionTypes.length > 0) {
      const tally = questionTypes.reduce((acc, t) => {
        const key = normalizeTypeName(t);
        acc[key] = (acc[key] || 0) + 1;
        return acc;
      }, {});
      const total = questionTypes.length;
      mix = {
        mcq: (tally.mcq || 0) / total,
        subjective: (tally.subjective || 0) / total,
        fill_blank: (tally.fill_blank || 0) / total,
      };
    }

    const questions = await generateSessionQuiz({
      moduleTitle, moduleDescription, sessionTitle,
      // The in-module quiz is deliberately 10 questions (that is the
      // requirement) — this used to fall back to 5.
      topics, keyPoints: sessionKeyPoints, numQuestions: numQuestions || 10, mix,
    });

    // AI unavailable — let the client fall back to its own deterministic
    // template questions rather than blocking the session on a slow retry.
    res.json({ success: true, data: questions || [], error: null });
  } catch (e) {
    console.error('[assessments generate-from-jd variant]', e.message);
    res.status(500).json({ success: false, data: null, error: 'Failed to load questions' });
  }
});

/**
 * POST /api/assessments/:assessmentId/employees/:userId/remind
 * Admin/manager sends a manual reminder to one employee for one assessment.
 * A manager may only remind employees getVisibleEmployeeIds returns for
 * them (their own team) — the same authorization helper users.js's
 * employee-list endpoint already uses, reused rather than reimplemented.
 */
// Emails an employee that an assessment was assigned or reassigned. Never
// throws and never blocks the response: delivery problems must not undo an
// assignment that was already saved.
async function notifyAssigned(assessment, user, startAt, dueAt, reassigned) {
  try {
    if (!user?.email || !EmailService.isEnabled()) return false;
    const when = dueAt ? `Please complete it by ${new Date(dueAt).toLocaleString()}.` : '';
    const from = startAt && new Date(startAt) > new Date() ? ` It opens on ${new Date(startAt).toLocaleString()}.` : '';
    const subject = `${reassigned ? 'Assessment reassigned' : 'New assessment assigned'}: ${assessment.title}`;
    const htmlBody = `<p>Hi ${user.name || 'there'},</p><p>The assessment <strong>${assessment.title}</strong> has been ${reassigned ? 'reassigned to you' : 'assigned to you'}.${from} ${when}</p>`;
    const textBody = `Hi ${user.name || 'there'}, the assessment "${assessment.title}" has been ${reassigned ? 'reassigned to you' : 'assigned to you'}.${from} ${when}`;
    const result = await EmailService.sendEmail(user.email, subject, htmlBody, textBody);
    return Boolean(result?.success);
  } catch (e) {
    console.warn('[assessments] assignment email failed:', e.message);
    return false;
  }
}

// Shared by assign + reassign: resolve and vet the requested employees against
// the caller's company and (for managers) their own team.
async function resolveAssignableUsers(req, assessment, userIds) {
  const isAdminLike = req.user.role === 'admin' || req.user.role === 'superadmin';
  const visible = isAdminLike ? null : await getVisibleEmployeeIds(req.user);
  const myCompany = req.user.companyId || 'default';
  const users = [];
  const skipped = [];
  const unique = [...new Set(userIds.map(String))];
  const found = await Promise.all(unique.map(id => UserStore.getUserById(id).catch(() => null)));
  unique.forEach((id, i) => {
    const user = found[i];
    if (!user) { skipped.push({ userId: id, reason: 'Employee not found' }); return; }
    const userCompany = user.companyId || 'default';
    const assessmentCompany = assessment.companyId || 'default';
    if (userCompany !== assessmentCompany) { skipped.push({ userId: id, name: user.name, reason: 'Employee belongs to a different company' }); return; }
    if (req.user.role !== 'superadmin' && myCompany !== 'default' && userCompany !== myCompany) { skipped.push({ userId: id, name: user.name, reason: 'Employee belongs to a different company' }); return; }
    if (user.role === 'admin' || user.role === 'superadmin') { skipped.push({ userId: id, name: user.name, reason: 'Admins cannot be assigned assessments' }); return; }
    if (user.status === 'inactive' || user.status === 'blocked') { skipped.push({ userId: id, name: user.name, reason: 'Employee account is not active' }); return; }
    if (visible && !visible.has(id)) { skipped.push({ userId: id, name: user.name, reason: 'Employee is not on your team' }); return; }
    users.push(user);
  });
  return { users, skipped };
}

function assertSameCompany(req, assessment) {
  const myCompany = req.user.companyId || 'default';
  if (req.user.role === 'superadmin') return true;
  if (myCompany === 'default') return true;
  return !assessment.companyId || assessment.companyId === myCompany;
}

/**
 * POST /api/assessments/:id/assign
 * Give an EXISTING assessment to more employees (a new joiner, or someone who
 * needs it again) with their own start and end date. Same questions as everyone
 * else on the assessment. Body:
 *   { userIds: string[], startDate?: ISO, endDate: ISO, retake?: boolean, notify?: boolean }
 * Employees already on the assessment and not yet completed are reassigned
 * (fresh attempt, new dates); completed ones are skipped unless retake is true.
 */
router.post('/:id/assign', authenticate, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const { userIds, startDate, endDate, retake = false, notify = true } = req.body || {};
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ success: false, data: null, error: 'Select at least one employee' });
    }
    if (userIds.length > 500) {
      return res.status(400).json({ success: false, data: null, error: 'You can assign to at most 500 employees at a time' });
    }
    const win = parseWindowInput({ startDate, endDate });
    if (win.error) return res.status(400).json({ success: false, data: null, error: win.error });

    const assessment = await Assessments.getById(req.params.id);
    if (!assessment || !assertSameCompany(req, assessment)) {
      return res.status(404).json({ success: false, data: null, error: 'Assessment not found' });
    }

    const { users, skipped: vetoed } = await resolveAssignableUsers(req, assessment, userIds);
    if (users.length === 0) {
      return res.status(400).json({ success: false, data: { skipped: vetoed }, error: vetoed[0]?.reason || 'No eligible employees selected' });
    }

    const out = await assignEmployeesToAssessment({
      assessmentId: assessment.id, users, startAt: win.startAt, dueAt: win.dueAt,
      assignedBy: req.user.userId, retake: retake === true,
    });
    if (out.error) return res.status(out.status || 400).json({ success: false, data: null, error: out.error });

    const byId = new Map(users.map(u => [u.userId || u.id, u]));
    let notified = 0;
    if (notify !== false) {
      const results = await Promise.all([
        ...out.added.map(x => notifyAssigned(assessment, byId.get(x.userId), win.startAt, win.dueAt, false)),
        ...out.reassigned.map(x => notifyAssigned(assessment, byId.get(x.userId), win.startAt, win.dueAt, true)),
      ]);
      notified = results.filter(Boolean).length;
    }

    res.json({
      success: true,
      data: {
        added: out.added, reassigned: out.reassigned,
        skipped: [...vetoed, ...out.skipped],
        startAt: win.startAt, dueAt: win.dueAt, notified,
      },
      error: null,
    });
  } catch (e) {
    console.error('[assessments assign]', e);
    res.status(500).json({ success: false, data: null, error: 'Failed to assign the assessment' });
  }
});

/**
 * POST /api/assessments/:assessmentId/employees/:userId/reassign
 * Give an employee who has NOT completed the assessment (not started, in
 * progress, or the deadline passed) the same questions again with new dates.
 * A completed employee needs { retake: true } and starts a new attempt; the
 * old attempt and report stay on record.
 * Body: { startDate?: ISO, endDate: ISO, retake?: boolean, notify?: boolean }
 */
router.post('/:assessmentId/employees/:userId/reassign', authenticate, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const { assessmentId, userId } = req.params;
    const { startDate, endDate, retake = false, notify = true } = req.body || {};
    const win = parseWindowInput({ startDate, endDate });
    if (win.error) return res.status(400).json({ success: false, data: null, error: win.error });

    const assessment = await Assessments.getById(assessmentId);
    if (!assessment || !assertSameCompany(req, assessment)) {
      return res.status(404).json({ success: false, data: null, error: 'Assessment not found' });
    }
    const current = assessment.employeeAssignments?.find(ea => ea.userId === userId);
    if (!current) return res.status(404).json({ success: false, data: null, error: 'Employee is not assigned to this assessment' });
    if (current.status === 'submitted' && retake !== true) {
      return res.status(400).json({ success: false, data: null, error: 'This employee already completed the assessment. Choose retake to give it again.' });
    }

    const { users, skipped } = await resolveAssignableUsers(req, assessment, [userId]);
    if (users.length === 0) {
      return res.status(403).json({ success: false, data: null, error: skipped[0]?.reason || 'You cannot reassign this employee' });
    }

    const out = await assignEmployeesToAssessment({
      assessmentId, users, startAt: win.startAt, dueAt: win.dueAt,
      assignedBy: req.user.userId, retake: retake === true,
    });
    if (out.error) return res.status(out.status || 400).json({ success: false, data: null, error: out.error });

    const notified = notify !== false ? await notifyAssigned(assessment, users[0], win.startAt, win.dueAt, true) : false;
    res.json({ success: true, data: { reassigned: out.reassigned, startAt: win.startAt, dueAt: win.dueAt, notified }, error: null });
  } catch (e) {
    console.error('[assessments reassign]', e);
    res.status(500).json({ success: false, data: null, error: 'Failed to reassign the assessment' });
  }
});

router.post('/:assessmentId/employees/:userId/remind', authenticate, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const { assessmentId, userId } = req.params;
    const assessment = await Assessments.getById(assessmentId);
    if (!assessment) return res.status(404).json({ success: false, data: null, error: 'Assessment not found' });

    if (req.user.role === 'manager') {
      const visible = await getVisibleEmployeeIds(req.user);
      if (!visible.has(userId)) {
        return res.status(403).json({ success: false, data: null, error: 'You can only send reminders to employees on your own team' });
      }
    }

    const assignment = assessment.employeeAssignments?.find(ea => ea.userId === userId);
    if (!assignment) return res.status(404).json({ success: false, data: null, error: 'Employee is not assigned to this assessment' });
    if (assignment.status === 'submitted') {
      return res.status(400).json({ success: false, data: null, error: 'This employee has already completed the assessment' });
    }
    if (assignment.status === 'cancelled') {
      return res.status(400).json({ success: false, data: null, error: 'This assignment was cancelled' });
    }

    // Cooldown: refuse a second manual reminder within 24h so a manager
    // clicking repeatedly can't spam the same employee.
    const REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000;
    const latest = await Reminders.getLatest(assessmentId, userId);
    if (latest && Date.now() - new Date(latest.sent_at).getTime() < REMINDER_COOLDOWN_MS) {
      const hoursAgo = Math.round((Date.now() - new Date(latest.sent_at).getTime()) / 3600000);
      return res.status(429).json({ success: false, data: null, error: `A reminder was already sent ${hoursAgo}h ago — please wait before sending another.`, lastSentAt: latest.sent_at });
    }

    // Same due_at-over-deadline priority as GET /my/submit — a 'relative'
    // scheduling policy's per-employee date, not the shared campaign date.
    const eaaForReminder = assessment.questionBankVersionId
      ? await EmployeeAssessmentAssignments.getOne(assessmentId, userId).catch(() => null)
      : null;
    const effectiveDeadline = resolveWindow(assessment, assignment, eaaForReminder).dueAt;
    const employee = await UserStore.getUserById(userId);
    const deadlineText = effectiveDeadline ? `by ${new Date(effectiveDeadline).toLocaleString()}` : 'soon';
    const subject = `Reminder: "${assessment.title}" is waiting for you`;
    const htmlBody = `<p>Hi ${employee?.name || 'there'},</p><p>You have an assessment — <strong>${assessment.title}</strong> — that hasn't been completed yet. Please complete it ${deadlineText}.</p>`;
    const textBody = `Hi ${employee?.name || 'there'}, you have an assessment "${assessment.title}" that hasn't been completed yet. Please complete it ${deadlineText}.`;

    let deliveryStatus = 'failed';
    let errorMessage = null;
    if (employee?.email && EmailService.isEnabled()) {
      const result = await EmailService.sendEmail(employee.email, subject, htmlBody, textBody);
      deliveryStatus = result?.success ? 'sent' : 'failed';
      errorMessage = result?.success ? null : (result?.error || 'Unknown email error');
    } else {
      errorMessage = !employee?.email ? 'Employee has no email on file' : 'Email is not configured on this server';
    }

    const reminder = await Reminders.create({
      assessmentId, employeeId: userId, senderId: req.user.userId, type: 'manual', deliveryStatus, errorMessage,
    });

    if (deliveryStatus !== 'sent') {
      return res.status(502).json({ success: false, data: reminder, error: errorMessage });
    }
    res.json({ success: true, data: reminder, error: null });
  } catch (e) {
    console.error('[assessments remind]', e.message);
    res.status(500).json({ success: false, data: null, error: 'Failed to send reminder' });
  }
});

/**
 * GET /api/assessments/:assessmentId/employees/:userId/reminders
 * Reminder history for one employee's assignment — powers the cooldown
 * indicator in the UI without requiring a send attempt to discover it.
 */
router.get('/:assessmentId/employees/:userId/reminders', authenticate, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const { assessmentId, userId } = req.params;
    if (req.user.role === 'manager') {
      const visible = await getVisibleEmployeeIds(req.user);
      if (!visible.has(userId)) {
        return res.status(403).json({ success: false, data: null, error: 'You can only view reminders for employees on your own team' });
      }
    }
    const reminders = await Reminders.getByAssignment(assessmentId, userId);
    res.json({ success: true, data: reminders, error: null });
  } catch (e) {
    console.error('[assessments reminders list]', e.message);
    res.status(500).json({ success: false, data: null, error: 'Failed to load reminder history' });
  }
});

/**
 * Shared gate for the per-employee roster endpoints (edit dates / delete):
 * assessment exists, same company, and a manager only for their own team.
 * Sends the error response itself and returns null when refused.
 */
async function loadForRosterEdit(req, res) {
  const { assessmentId, userId } = req.params;
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(String(assessmentId)) || !/^[A-Za-z0-9_-]{1,100}$/.test(String(userId))) {
    res.status(400).json({ success: false, data: null, error: 'Invalid id' });
    return null;
  }
  const assessment = await Assessments.getById(assessmentId);
  if (!assessment || !assertSameCompany(req, assessment)) {
    res.status(404).json({ success: false, data: null, error: 'Assessment not found' });
    return null;
  }
  if (req.user.role === 'manager') {
    const visible = await getVisibleEmployeeIds(req.user);
    if (!visible.has(userId)) {
      res.status(403).json({ success: false, data: null, error: 'You can only manage employees on your own team' });
      return null;
    }
  }
  return assessment;
}

/**
 * PUT /api/assessments/:assessmentId/employees/:userId
 * Edit one employee's start/end window (and optional notes) WITHOUT resetting
 * their attempt or answers. Body: { startDate?: ISO, endDate: ISO, notes?: string }
 */
router.put('/:assessmentId/employees/:userId', authenticate, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const assessment = await loadForRosterEdit(req, res);
    if (!assessment) return;
    const out = await editEmployeeWindow({ assessmentId: assessment.id, userId: req.params.userId, body: req.body || {}, actor: req.user });
    if (out.notFound) return res.status(404).json({ success: false, data: null, error: 'Assessment not found' });
    if (out.error) return res.status(out.status || 400).json({ success: false, data: null, error: out.error });
    res.json({ success: true, data: { userId: req.params.userId, startAt: out.startAt, dueAt: out.dueAt, notes: out.entry.notes ?? null }, error: null });
  } catch (e) {
    console.error('[assessments edit employee]', e);
    res.status(500).json({ success: false, data: null, error: 'Failed to update the dates' });
  }
});

/**
 * DELETE /api/assessments/:assessmentId/employees/:userId
 * HARD delete of one employee's assignment everywhere (roster, assignment row,
 * report, submission, reminders). The employee no longer sees it; auto-assign
 * will not bring it back (tombstone). Only an audit event is kept.
 */
router.delete('/:assessmentId/employees/:userId', authenticate, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const assessment = await loadForRosterEdit(req, res);
    if (!assessment) return;
    const out = await deleteEmployeeAssignment({ assessmentId: assessment.id, userId: req.params.userId, actor: req.user });
    if (out.notFound) return res.status(404).json({ success: false, data: null, error: 'Employee is not assigned to this assessment' });
    res.json({ success: true, data: { userId: req.params.userId, assessmentId: assessment.id, hadResults: out.hadResults, removed: out.counts }, error: null });
  } catch (e) {
    console.error('[assessments delete employee]', e);
    res.status(500).json({ success: false, data: null, error: 'Failed to delete the assignment' });
  }
});

/**
 * GET /api/assessments/:id
 * Get single assessment
 */
router.get('/:id', authenticate, async (req, res) => {
  try {
    const assessment = await Assessments.getById(req.params.id);
    if (!assessment) return res.status(404).json({ success: false, data: null, error: 'Not found' });

    const isPrivileged = ['admin', 'manager', 'superadmin'].includes(req.user.role);
    if (!isPrivileged) {
      const myAssignment = assessment.employeeAssignments?.find(ea => ea.userId === req.user.userId);
      if (!myAssignment) return res.status(403).json({ success: false, data: null, error: 'Access denied' });
      const { questions: resolvedQuestions } = await resolveEmployeeQuestions(assessment, myAssignment, req.user.userId);
      const resolved = resolvedQuestions ? { ...myAssignment, questions: resolvedQuestions } : myAssignment;
      const { removedAssignments: _removed, ...forEmployee } = assessment;
      return res.json({ success: true, data: { ...forEmployee, employeeAssignments: [resolved] }, error: null });
    }

    if (!canAccessAssessment(req.user, assessment)) {
      return res.status(403).json({ success: false, data: null, error: 'Access denied' });
    }

    // ?light=1: same slim roster as the list (no question text) - used to refresh one
    // row after assign/reassign without re-downloading every employee's paper.
    if (req.query?.light === '1') return res.json({ success: true, data: toListAssessment(assessment), error: null });

    res.json({ success: true, data: await hydrateAssignmentsForAdmin(assessment, { shared: req.query?.shared === '1' }), error: null });
  } catch (e) {
    console.error('[assessments/:id] error:', e.message);
    res.status(500).json({ success: false, data: null, error: 'Failed to load assessment' });
  }
});

/**
 * POST /api/assessments/:id/start
 * Records when the employee actually opened the paper (`attemptStartedAt`), so
 * reports can show "started" and "time taken". Idempotent: the first call wins,
 * later calls (page refresh) change nothing.
 *
 * Deliberately NOT `startedAt` / status 'in_progress': those lock the question
 * set (see isAssignmentLocked) and version-backed assignments hold no embedded
 * questions, so locking here would break delivery.
 */
router.post('/:id/start', authenticate, async (req, res) => {
  try {
    const userId = req.user.userId;
    const assessment = await Assessments.getById(req.params.id);
    if (!assessment) return res.status(404).json({ success: false, data: null, error: 'Assessment not found' });
    const entry = assessment.employeeAssignments?.find(ea => ea.userId === userId);
    if (!entry) return res.status(403).json({ success: false, data: null, error: 'You are not assigned to this assessment' });

    // Nothing to record once the attempt is finished or already started.
    if (entry.status === 'submitted' || entry.status === 'cancelled' || entry.attemptStartedAt) {
      return res.json({ success: true, data: { attemptStartedAt: entry.attemptStartedAt || null, recorded: false }, error: null });
    }

    const eaaRow = assessment.questionBankVersionId
      ? await EmployeeAssessmentAssignments.getOne(assessment.id, userId).catch(() => null)
      : null;
    const win = resolveWindow(assessment, entry, eaaRow);
    const now = new Date();
    if (win.startAt && now < new Date(win.startAt)) {
      return res.status(403).json({ success: false, data: null, error: 'This assessment is not open yet' });
    }
    if (win.dueAt && now > new Date(win.dueAt)) {
      return res.status(403).json({ success: false, data: null, error: 'The deadline for this assessment has passed' });
    }

    // The roster is one shared JSON array, so re-read right before writing and
    // verify afterwards; another employee starting at the same moment could
    // otherwise overwrite our write.
    const startedIso = now.toISOString();
    let saved = null;
    for (let attempt = 0; attempt < 3 && !saved; attempt++) {
      const fresh = await Assessments.getById(req.params.id);
      const roster = Array.isArray(fresh?.employeeAssignments) ? [...fresh.employeeAssignments] : [];
      const i = roster.findIndex(ea => ea.userId === userId);
      if (i < 0) break;
      if (roster[i].status === 'submitted' || roster[i].attemptStartedAt) { saved = roster[i].attemptStartedAt || null; break; }
      roster[i] = { ...roster[i], attemptStartedAt: startedIso, status: 'in_progress' };
      await Assessments.update(req.params.id, { employeeAssignments: roster, updatedAt: startedIso });
      const check = await Assessments.getById(req.params.id);
      const mine = check?.employeeAssignments?.find(ea => ea.userId === userId);
      if (mine?.attemptStartedAt) saved = mine.attemptStartedAt;
    }
    res.json({ success: true, data: { attemptStartedAt: saved || startedIso, recorded: Boolean(saved) }, error: null });
  } catch (e) {
    console.error('[POST /api/assessments/:id/start]', e.message);
    res.status(500).json({ success: false, data: null, error: 'Failed to record the start time' });
  }
});

/**
 * POST /api/assessments/:id/progress
 * Safe incremental draft persistence — preserves answer state without submitting.
 */
router.post('/:id/progress', authenticate, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { answers } = req.body || {};
    const assessment = await Assessments.getById(req.params.id);
    if (!assessment) return res.status(404).json({ success: false, data: null, error: 'Assessment not found' });
    const entry = assessment.employeeAssignments?.find(ea => ea.userId === userId);
    if (!entry) return res.status(403).json({ success: false, data: null, error: 'Not assigned to this assessment' });
    if (entry.status === 'submitted') {
      return res.json({ success: true, data: { status: 'submitted' }, error: null });
    }
    const nowIso = new Date().toISOString();
    const roster = (assessment.employeeAssignments || []).map(ea => {
      if (ea.userId !== userId) return ea;
      return {
        ...ea,
        status: ea.status === 'submitted' ? 'submitted' : 'in_progress',
        draftAnswers: answers !== undefined ? answers : ea.draftAnswers,
        lastActiveAt: nowIso,
      };
    });
    await Assessments.update(req.params.id, { employeeAssignments: roster, updatedAt: nowIso });
    res.json({ success: true, data: { savedAt: nowIso }, error: null });
  } catch (e) {
    console.error('[POST /api/assessments/:id/progress]', e.message);
    res.status(500).json({ success: false, data: null, error: 'Failed to save progress' });
  }
});

/**
 * Everything a report download needs, frozen at submit time so it never
 * depends on a later live lookup (employee moved team, renamed, etc.).
 */
async function buildSubmitSnapshot({ assessment, assignment, eaaRow, actor, submittedAt }) {
  const user = await UserStore.getUserById(actor.userId).catch(() => null);
  let managerId = user?.managerId || null;
  let managerName = '';
  if (managerId) {
    const m = await UserStore.getUserById(managerId).catch(() => null);
    managerName = m?.name || '';
  }
  if (!managerName) {
    const groups = await Groups.getAll().catch(() => []);
    const g = (groups || []).find(x => (x.employeeIds || []).includes(actor.userId));
    if (g) { managerId = managerId || g.managerId || null; managerName = g.managerName || ''; }
  }
  let companyName = user?.companyName || '';
  if (!companyName) {
    const cid = assessment.companyId || actor.companyId;
    if (cid && cid !== 'default') companyName = (await Companies.getById(cid).catch(() => null))?.name || '';
  }

  const win = resolveWindow(assessment, assignment, eaaRow);
  const limitMin = normalizeDuration(assessment.duration);
  // No recorded start (old client, or /start failed): fall back to the submit
  // time and flag it so exports show the start as unknown rather than invent it.
  const startKnown = Boolean(assignment.attemptStartedAt);
  return {
    employeeId: user?.employeeId || '',
    department: user?.department || '',
    phone: user?.phone || '',
    userEmail: actor.email || assignment.userEmail || user?.email || '',
    managerId,
    managerName,
    companyName,
    assessmentType: assessment.assessmentType || '',
    timeTakenSeconds: startKnown ? timeTakenSeconds(assignment.attemptStartedAt, submittedAt, limitMin) : null,
    attemptNumber: (Array.isArray(assignment.attempts) ? assignment.attempts.length : 0) + 1,
    assignedAt: assignment.assignedAt || null,
    startAt: win.startAt || null,
    dueAt: win.dueAt || null,
    attemptStartedAt: startKnown ? assignment.attemptStartedAt : submittedAt,
    attemptStartUnknown: !startKnown,
  };
}

/**
 * POST /api/assessments/:id/submit
 * Employee submits their assessment → auto-generates report
 */
router.post('/:id/submit', authenticate, async (req, res) => {
  try {
    // Accept both `answers` (new frontend format) and `responses` (legacy)
    const { answers, responses: rawResponses } = req.body;
    const assessment = await Assessments.getById(req.params.id);

    if (!assessment) return res.status(404).json({ success: false, data: null, error: 'Assessment not found' });

    const assignmentIdx = assessment.employeeAssignments?.findIndex(ea => ea.userId === req.user.userId);

    if (assignmentIdx === -1 || assignmentIdx === undefined || assignmentIdx == null) {
      return res.status(403).json({ success: false, data: null, error: 'You are not assigned to this assessment' });
    }

    const assignment = assessment.employeeAssignments[assignmentIdx];
    if (assignment.status === 'submitted') {
      return res.status(400).json({ success: false, data: null, error: 'Assessment already submitted' });
    }

    // Needed both for the deadline check below and to stamp the submission
    // onto the versioned assignment row. Fetched whenever the assessment is
    // version-backed (previously only when the embedded array was absent, so
    // a version-backed assessment that also carried a legacy embedded array
    // never recorded its submission here).
    const eaaRow = assessment.questionBankVersionId
      ? await EmployeeAssessmentAssignments.getOne(assessment.id, req.user.userId).catch(() => null)
      : null;

    // Per-employee due_at (set once at assignment time under a 'relative'
    // scheduling policy) takes priority over the assessment's shared
    // `deadline` — same resolution order as GET /my, so a submission is
    // never rejected/accepted inconsistently with what the employee was
    // shown as their deadline.
    const effectiveDeadline = resolveWindow(assessment, assignment, eaaRow).dueAt;
    if (effectiveDeadline && new Date() > new Date(effectiveDeadline)) {
      return res.status(403).json({ success: false, data: null, error: 'Submission deadline has passed' });
    }

    // Resolve through the SAME helper GET /my and GET /:id use, so the set
    // being scored is always identical to the set that was served.
    const { questions: resolvedForScoring } = await resolveEmployeeQuestions(assessment, assignment, req.user.userId);
    const questions = resolvedForScoring || [];

    if (questions.length === 0) {
      console.error(`[submit] Cannot score assessment ${req.params.id}/${req.user.userId}: resolved 0 questions`);
      return res.status(500).json({
        success: false,
        data: null,
        error: 'Unable to load assessment questions for scoring. Please contact your administrator.',
      });
    }

    // Safety net against the exact class of bug being fixed here: if the
    // client answered more questions than we just resolved, the two sides
    // disagree about the question set and scoring positionally would silently
    // drop answers and compute against the wrong denominator. Refuse rather
    // than record a wrong score.
    const highestAnsweredIndex = Array.isArray(answers)
      ? answers.reduce((max, a) => (typeof a?.questionIndex === 'number' && a.questionIndex > max ? a.questionIndex : max), -1)
      : (Array.isArray(rawResponses) ? rawResponses.length - 1 : -1);
    if (highestAnsweredIndex >= questions.length) {
      console.error(`[submit] Question-set mismatch for ${req.params.id}/${req.user.userId}: client answered up to index ${highestAnsweredIndex} but server resolved ${questions.length} questions`);
      return res.status(409).json({
        success: false,
        data: null,
        error: 'This assessment was updated while you were taking it. Please reload and start again — your answers were not scored.',
      });
    }

    // Normalise answers into dense array: responses[i] = { answer: string }
    const responses = normaliseResponses(answers, rawResponses, questions.length);

    console.log(`[submit] Assessment ${req.params.id} — ${questions.length} questions, ${responses.filter(r => r?.answer).length} answered`);

    // Score the submission — pass/fail and classification must use the SAME
    // threshold everywhere a submission's result is shown (admin export,
    // employee report, manager dashboard), so resolve it once here from the
    // real per-assessment setting rather than letting each consumer guess.
    const passThreshold = assessment.settings?.passPercentage ?? 80;
    const companyThresholds = await AssessmentThresholds.getByCompany(req.user.companyId || 'default').catch(() => null);
    const scoring = scoreSubmission(questions, responses, passThreshold, companyThresholds?.thresholds);

    // Re-fetch the assessment immediately before writing to shrink the race
    // window against a concurrent submit for the same employee — this is a
    // shared JSONB array (no per-row locking), so a stale in-memory copy
    // spliced back in can silently clobber a submission that landed in the
    // gap between our initial fetch and now (scoring/question-resolution can
    // take a while). Re-checking status here also stops a double-submit from
    // scoring twice and creating a duplicate report.
    const freshAssessment = await Assessments.getById(req.params.id);
    const freshIdx = freshAssessment?.employeeAssignments?.findIndex(ea => ea.userId === req.user.userId);
    if (freshIdx === -1 || freshIdx === undefined || freshIdx == null) {
      return res.status(403).json({ success: false, data: null, error: 'You are not assigned to this assessment' });
    }
    if (freshAssessment.employeeAssignments[freshIdx].status === 'submitted') {
      return res.status(400).json({ success: false, data: null, error: 'Assessment already submitted' });
    }

    const submittedAt = new Date().toISOString();
    // Snapshot for exports (identity, manager, company, schedule, time taken).
    // Use the FRESH roster entry so a start time recorded by /start is seen.
    const snapshot = await buildSubmitSnapshot({
      assessment, assignment: freshAssessment.employeeAssignments[freshIdx], eaaRow, actor: req.user, submittedAt,
    }).catch((e) => { console.warn('[submit] snapshot failed, exports will fall back to live lookups:', e.message); return {}; });
    const { userEmail: _snapEmail, startAt: snapStart, dueAt: snapDue, ...rosterSnapshot } = snapshot;
    const updatedAssignments = [...freshAssessment.employeeAssignments];
    const priorEntry = freshAssessment.employeeAssignments[freshIdx];
    updatedAssignments[freshIdx] = {
      ...priorEntry,
      ...rosterSnapshot,
      startAt: priorEntry.startAt || snapStart || null,
      dueAt: priorEntry.dueAt || snapDue || null,
      status: 'submitted',
      submittedAt,
      responses,      // save normalised responses
      scoring,
    };

    // Generate and persist the full report BEFORE flipping the assessment to
    // "submitted" — if report creation fails, the assignment stays
    // unsubmitted so the employee can retry, instead of being permanently
    // locked out (by the status==='submitted' guard above) with no report.
    const report = {
      id: randomUUID(),
      assessmentId: assessment.id,
      assessmentTitle: assessment.title,
      userId: req.user.userId,
      companyId: req.user.companyId || 'default',
      userName: req.user.name || assignment.userName,
      jobRole: assignment.jobRole,
      submittedAt,
      ...scoring,
      ...snapshot,
      questions,
      responses,
      generatedAt: new Date().toISOString(),
      improvementRecommendations: scoring.weakAreas?.length
        ? scoring.weakAreas.map(a => `Focus on strengthening "${a}" through targeted practice and study`)
        : [],
    };

    await Reports.create(report);

    // Upgrade the template improvementRecommendations to genuinely specific,
    // AI-generated guidance in the background — submission must not wait on
    // an LLM call. The template already saved above is a perfectly usable
    // placeholder if this never completes (LLM down, etc.).
    if (scoring.weakAreas?.length > 0) {
      setImmediate(async () => {
        try {
          const cacheKey = `improvement_recs_${LLMCache.hash(JSON.stringify(scoring.weakAreas) + (assignment.jobRole || ''))}`;
          let recommendations = LLMCache.get(cacheKey);
          if (!recommendations) {
            const prompt = `An employee in the role "${assignment.jobRole || 'this position'}" scored weak on these specific skill areas from an assessment: ${scoring.weakAreas.map(a => `"${a}"`).join(', ')}.
For EACH weak area, write one concrete, specific improvement recommendation (1-2 sentences) — name actual practice methods, resources, or exercises relevant to that skill, not generic advice like "practice more". Return ONLY a JSON object: {"recommendations": ["...", "..."]} with exactly ${scoring.weakAreas.length} items, in the same order as the weak areas listed.`;
            const result = await GeminiService.generateJSONFast(prompt);
            if (Array.isArray(result?.recommendations) && result.recommendations.length === scoring.weakAreas.length) {
              recommendations = result.recommendations;
              LLMCache.set(cacheKey, recommendations, LLMCache.TTL.MODULE);
            }
          }
          if (recommendations) {
            await Reports.update(report.id, { improvementRecommendations: recommendations });
          }
        } catch (e) {
          console.warn('[assessment submit] AI improvement recommendations failed, template stays:', e.message);
        }
      });
    }

    // Persist updated assessment to Supabase
    await Assessments.update(req.params.id, {
      employeeAssignments: updatedAssignments,
      updatedAt: new Date().toISOString(),
    });

    // Version-backed assignments also update their own row — this is the
    // record that keeps a completed assessment tied to the exact bank version
    // the employee was tested on, independent of any later regenerate/approve.
    if (eaaRow) {
      await EmployeeAssessmentAssignments.updateSubmission(eaaRow.id, {
        status: 'submitted',
        submittedAt,
        scoring,
      });
    }

    // ── Post-assessment training module generation (adaptive & idempotent) ──────
    setImmediate(async () => {
      const pmRecordId = `pm_${report.id}`;
      const targetUserId = req.user.userId;
      try {
        const companySettings = await PlatformSettings.getByCompany(req.user.companyId || 'default').catch(() => null);
        const autoModuleDisabled = assessment.autoGenerateModules === false ||
                                  companySettings?.general?.autoPostAssessmentModules === false;

        const user = await UserStore.getUserById(targetUserId).catch(() => null);
        const score = report.score || 0;
        const hasGaps = (report.weakAreas && report.weakAreas.length > 0) || (report.missingCompetencies && report.missingCompetencies.length > 0);

        if (autoModuleDisabled || (score >= 95 && !hasGaps)) {
          console.log(`[post-assessment] Auto module not required for assessment=${req.params.id} user=${targetUserId} (score=${score}, hasGaps=${hasGaps}).`);
          await Reports.update(report.id, { moduleGenerationStatus: 'not_required' }).catch(() => {});
          await PendingModules.create({
            id: pmRecordId,
            assessmentId: req.params.id,
            assessmentTitle: assessment.title || 'Assessment',
            reportId: report.id,
            userId: targetUserId,
            userName: user?.name || req.user.name || 'Employee',
            companyId: req.user.companyId || 'default',
            status: 'not_required',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }).catch(() => {});
          return;
        }

        // Idempotency: skip if already assigned for this submission
        const existingMA = (await ModuleAssignments.getByUserId(targetUserId).catch(() => [])).find(a => a.assessmentReportId === report.id);
        if (existingMA) {
          console.log(`[auto-assign] Module already assigned for report=${report.id}, skipping duplicate generation.`);
          await Reports.update(report.id, { moduleGenerationStatus: 'assigned', generatedModuleId: existingMA.moduleId }).catch(() => {});
          await PendingModules.update(pmRecordId, { status: 'assigned', moduleId: existingMA.moduleId, updatedAt: new Date().toISOString() }).catch(() => {});
          return;
        }

        // 1. Pending status
        await Reports.update(report.id, { moduleGenerationStatus: 'pending' }).catch(() => {});
        await PendingModules.create({
          id: pmRecordId,
          assessmentId: req.params.id,
          assessmentTitle: assessment.title || 'Assessment',
          reportId: report.id,
          userId: targetUserId,
          userName: user?.name || req.user.name || 'Employee',
          companyId: req.user.companyId || 'default',
          status: 'pending',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }).catch(() => {});

        // 2. Processing status
        await Reports.update(report.id, { moduleGenerationStatus: 'processing' }).catch(() => {});
        await PendingModules.update(pmRecordId, { status: 'processing', updatedAt: new Date().toISOString() }).catch(() => {});

        console.log(`[auto-assign] Starting module generation for user=${targetUserId} report=${report.id}`);

        const skills = report.weakAreas?.length > 0
          ? report.weakAreas
          : report.missingCompetencies?.length > 0
            ? report.missingCompetencies
            : ['Core Skills'];
        const jdContext = (user?.jobDescription || '').slice(0, 2000);
        const jdSkillsCtx = (user?.jdSkills || []).join(', ');
        const jobRole = report.jobRole || user?.jobRole || 'Professional';
        const classification = report.performanceClassification?.label || 'Average';

        // ── Adaptive learning-path sizing (enterprise LMS pattern) ──────────
        // Base length from performance classification, then adjusted by the
        // actual number of skill gaps and JD complexity — so two employees with
        // the same score but different gap profiles get different journeys.
        const depthMap = {
          'Critical':         { numSessions: 8, difficulty: 'beginner',     priority: 'urgent', pathType: 'Extended Learning Journey',  dailyMinutes: 60 },
          'Needs Improvement':{ numSessions: 6, difficulty: 'intermediate', priority: 'high',   pathType: 'Structured Learning Plan',   dailyMinutes: 50 },
          'Average':          { numSessions: 5, difficulty: 'intermediate', priority: 'high',   pathType: 'Standard Learning Plan',     dailyMinutes: 45 },
          'Good':             { numSessions: 4, difficulty: 'intermediate', priority: 'medium', pathType: 'Focused Learning Plan',      dailyMinutes: 40 },
          'Excellent':        { numSessions: 3, difficulty: 'advanced',     priority: 'medium', pathType: 'Targeted Skill Boost',       dailyMinutes: 35 },
          'Outstanding':      { numSessions: 2, difficulty: 'advanced',     priority: 'low',    pathType: 'Refresher',                  dailyMinutes: 30 },
        };
        const base = depthMap[classification] || depthMap['Average'];
        // Gap-count adjustment: many distinct gaps need more runway; very few need less.
        const gapCount = skills.length;
        let numSessions = base.numSessions;
        if (gapCount >= 6) numSessions += 2;
        else if (gapCount >= 4) numSessions += 1;
        else if (gapCount <= 1 && numSessions > 3) numSessions -= 1;
        // JD complexity adjustment: long, skill-dense JDs warrant slightly deeper coverage.
        const jdComplexity = (user?.jdSkills?.length || 0) >= 8 || jdContext.length > 1500;
        if (jdComplexity && numSessions < 10) numSessions += 1;
        numSessions = Math.min(Math.max(numSessions, 2), 10);
        const depth = { ...base, numSessions };

        // Module generation — routed through GeminiService (multi-key Gemini + Cerebras/Groq
        // fallback + rate-pacing) with an LLMCache tier, instead of a raw single-key Groq fetch.
        let moduleContent = null;
        {
          try {
            const prompt = `Design a personalized corporate learning journey for an employee based on their assessment results. You are an enterprise L&D instructional designer.

=== PERSONALIZATION PRIORITY (highest first) ===
1. Assessment performance: ${classification}, score ${score}%
2. Specific skill gaps found in the assessment (listed below)
3. Job Description requirements
4. Job Role: ${jobRole}

=== EMPLOYEE CONTEXT ===
Job Role: ${jobRole}
Classification: ${classification} (Score: ${score}%)
Path Type: ${depth.pathType} (${depth.numSessions} days, ~${depth.dailyMinutes} min/day)
${jdSkillsCtx ? `JD Skills: ${jdSkillsCtx}` : ''}
${jdContext ? `Job Description:\n${jdContext}` : ''}

=== SKILL GAPS (address ALL of these) ===
${skills.map((s, i) => `${i + 1}. ${s}`).join('\n')}

=== LEARNING JOURNEY DESIGN RULES ===
1. Generate EXACTLY ${depth.numSessions} sessions — one per day, ~${depth.dailyMinutes} minutes each.
2. Each session must directly address a specific skill gap above. Cover ALL gaps across the journey.
3. Session content must match the employee's job domain (${jobRole}) — no generic tech content for non-technical roles.
4. Progressive structure: Day 1 = foundations of the weakest area; middle days = applied practice per gap; the FINAL session = capstone that integrates all gaps (mark it "type": "capstone") with a realistic workplace case study and a slightly harder final quiz.
5. Each session MUST include:
   - learningObjectives: 2-3 specific "By the end of this session you will be able to..." statements
   - topics, keyPoints (6-8 substantial, specific takeaways — this is the core content, not a summary afterthought)
   - definitions: 3-4 domain-specific terms this employee needs for this exact topic, each with a precise definition
   - explanation: 2-3 paragraphs teaching the material like a subject-matter expert briefing this specific employee — reference their actual JD wording or assessment gap wording where relevant, not generic industry boilerplate
   - visual: ONLY when genuinely natural for this session's content — a flowchart for a real sequential process, or a bar/pie chart for genuinely comparable/proportional data; set type "none" and omit flowSteps/data otherwise. Never force one.
   - quiz: 3-5 scenario-based multiple-choice questions on that day's topic
6. Do NOT include a practical exercise or case study — the platform's quiz already handles applied assessment; keep this response focused on explanation/keyPoints/definitions/visual/quiz.
7. Vary sentence structure and phrasing across sessions and avoid interchangeable filler ("plays a crucial role", "in today's fast-paced environment") — every session should read like it could only apply to THIS employee's actual role and gaps, not be reusable verbatim for a different one.
8. Module-level: objectives (what the journey covers) and expectedOutcomes (observable on-the-job behaviors after completion).

Return ONLY valid JSON matching exactly this structure:
{
  "title": "string (specific, not generic)",
  "description": "string (2-3 sentences)",
  "objectives": ["string", ...],
  "expectedOutcomes": ["observable on-the-job behavior", ...],
  "estimatedDuration": "${depth.numSessions} days",
  "sessions": [
    {
      "title": "string",
      "dayNumber": 1,
      "type": "learning | capstone",
      "duration": "${depth.dailyMinutes} mins",
      "learningObjectives": ["By the end of this session...", ...],
      "topics": ["string", ...],
      "keyPoints": ["string", ...],
      "definitions": [{"term": "string", "definition": "string"}, ...],
      "explanation": "2-3 paragraphs, specific to this employee's role/gap/JD",
      "visual": {
        "type": "flowchart | bar | pie | none",
        "title": "string",
        "flowSteps": ["only when type is flowchart"],
        "data": [{"label": "string", "value": 0}]
      },
      "quiz": [
        {
          "question": "scenario-based question",
          "options": ["A) ...", "B) ...", "C) ...", "D) ..."],
          "answer": "A",
          "explanation": "string"
        }
      ]
    }
  ]
}`;

            const cacheKey = `autoassign_module_${LLMCache.hash(jobRole + skills.join(',') + classification + depth.numSessions + jdContext.slice(0, 100))}`;
            const cached = LLMCache.get(cacheKey);
            if (cached) {
              moduleContent = cached;
            } else {
              const result = await GeminiService.generateJSON(prompt, '', { maxTokens: 8000 });
              if (result?.sessions && Array.isArray(result.sessions) && result.sessions.length > 0) {
                moduleContent = result;
                LLMCache.set(cacheKey, moduleContent, LLMCache.TTL.MODULE);
                console.log(`[auto-assign] Generated module: "${moduleContent.title}" with ${moduleContent.sessions?.length} sessions`);
              }
            }
          } catch (e) {
            console.warn('[auto-assign] Module generation failed:', e.message);
          }
        }

        // Build sessions with day-based unlock dates
        const startDate = new Date();
        const rawSessions = moduleContent?.sessions?.length > 0
          ? moduleContent.sessions
          : Array.from({ length: depth.numSessions }, (_, i) => {
              const isCapstone = i === depth.numSessions - 1;
              // Non-wrapping: `skills[i % skills.length]` repeated the same
              // gap verbatim every few days whenever there were fewer gaps
              // than days, which is why fallback modules read identically
              // day to day. Later days get an explicit progression stage.
              const STAGES = ['Applied', 'Advanced', 'In Practice', 'Review & Integration'];
              const s = i < skills.length
                ? skills[i]
                : `${skills[i % skills.length]} — ${STAGES[Math.min(Math.floor(i / skills.length) - 1, STAGES.length - 1)]}`;
              return {
                title: isCapstone ? `Day ${i + 1}: Capstone — Applying ${skills.slice(0, 3).join(', ')}` : `Day ${i + 1}: ${s}`,
                dayNumber: i + 1,
                type: isCapstone ? 'capstone' : 'learning',
                duration: `${depth.dailyMinutes} mins`,
                learningObjectives: isCapstone
                  ? [`By the end of this session you will be able to integrate ${skills.slice(0, 3).join(', ')} in a realistic ${jobRole} scenario`]
                  : [`By the end of this session you will be able to explain the core principles of ${s}`, `By the end of this session you will be able to apply ${s} in your daily ${jobRole} work`],
                topics: [s],
                keyPoints: [`Understanding ${s}`, `Applying ${s} in ${jobRole} context`, `Common pitfalls with ${s}`, `How ${s} connects to your day-to-day ${jobRole} responsibilities`],
                definitions: [{ term: s, definition: `A skill area identified in your assessment as needing development, specific to the ${jobRole} role.` }],
                explanation: `This session focuses on ${s}, one of the gap areas identified in your recent assessment. Strengthening ${s} directly supports your effectiveness as a ${jobRole}, and the concepts here build toward the capstone session where you'll apply everything together.`,
                visual: { type: 'none' },
                quiz: [{
                  question: `What is the most important aspect of ${s} for a ${jobRole}?`,
                  options: ['A) Memorizing theory only', `B) Applying ${s} practically`, 'C) Avoiding it entirely', 'D) Delegating to others'],
                  answer: 'B',
                  explanation: `Practical application of ${s} is critical for ${jobRole} effectiveness.`,
                }],
              };
            });

        // Same quiz-type normalization as modules.js — neither the LLM output
        // above nor this file's own deterministic fallback quiz stamps a
        // `type` field, and the employee-facing renderer gates strictly on
        // it, leaving the answer area blank for anything unrecognized.
        const KNOWN_QUIZ_TYPES = new Set(['mcq', 'fill_blank', 'subjective']);
        rawSessions.forEach(session => {
          if (!Array.isArray(session.quiz)) return;
          session.quiz.forEach(q => {
            if (!KNOWN_QUIZ_TYPES.has(q.type)) {
              q.type = Array.isArray(q.options) && q.options.length > 0 ? 'mcq' : 'subjective';
            }
          });
        });

        let sessions = rawSessions.map((s, i) => {
          const dayNumber = s.dayNumber || (i + 1);
          const unlockDate = new Date(startDate);
          unlockDate.setDate(unlockDate.getDate() + (dayNumber - 1));
          return { ...s, dayNumber, sessionIndex: i, unlockDate: unlockDate.toISOString() };
        });

        // Generate every remaining day's Knowledge Quiz NOW, in parallel, so
        // it's already sitting in the DB before this employee ever opens any
        // specific day — the main content-generation call above can omit or
        // truncate a session's quiz if the response nears its token budget,
        // and this closes that gap regardless of cause. Without this, the
        // first time a day without an embedded quiz was opened, the employee
        // sat on a live "Generating your knowledge quiz…" LLM call.
        sessions = await ensureAllSessionQuizzes(sessions, { moduleTitle: moduleContent?.title, moduleDescription: moduleContent?.description });

        const estimatedDays = sessions.length;
        const endDate = new Date(startDate);
        endDate.setDate(endDate.getDate() + estimatedDays + 2);

        const moduleTitle = moduleContent?.title || `${classification} Training Plan: ${skills.slice(0, 2).join(' & ')}`;
        console.log(`[auto-assign] Creating module "${moduleTitle}" (${sessions.length} sessions, ${depth.difficulty})`);

        // Derived from this employee's ACTUAL generated sessions (not a
        // separate LLM call) — the Plan/Roadmap tab previously showed
        // nothing for auto-assigned modules because this pipeline never
        // populated a `roadmap` field at all, even though the module-level
        // objectives/expectedOutcomes/pathType below were already being
        // generated per-employee and simply never surfaced anywhere.
        const phaseSplit = Math.max(1, Math.ceil(sessions.length / 3));
        const roadmap = [
          {
            title: 'Foundation',
            description: `Days 1-${Math.min(phaseSplit, sessions.length)}: ${sessions.slice(0, phaseSplit).map(s => s.title).join('; ')}`,
            duration: `Day${phaseSplit > 1 ? 's' : ''} 1-${Math.min(phaseSplit, sessions.length)}`,
          },
          ...(sessions.length > phaseSplit ? [{
            title: 'Application',
            description: `Days ${phaseSplit + 1}-${Math.min(phaseSplit * 2, sessions.length)}: ${sessions.slice(phaseSplit, phaseSplit * 2).map(s => s.title).join('; ')}`,
            duration: `Days ${phaseSplit + 1}-${Math.min(phaseSplit * 2, sessions.length)}`,
          }] : []),
          ...(sessions.length > phaseSplit * 2 ? [{
            title: 'Mastery',
            description: `Days ${phaseSplit * 2 + 1}-${sessions.length}: ${sessions.slice(phaseSplit * 2).map(s => s.title).join('; ')}`,
            duration: `Days ${phaseSplit * 2 + 1}-${sessions.length}`,
          }] : []),
        ];

        // Create module in DB (null createdBy avoids FK issues)
        const newModule = await db.createModule({
          title: moduleTitle,
          description: moduleContent?.description || `Personalized ${depth.difficulty} training for ${jobRole} targeting: ${skills.join(', ')}`,
          category: jobRole || 'Training',
          difficulty: depth.difficulty,
          estimatedDuration: `${estimatedDays} days`,
          skills,
          tasks: sessions.map(s => ({
            title: s.title, duration: s.duration, type: 'session',
            dayNumber: s.dayNumber, topics: s.topics || [],
          })),
          resources: moduleContent?.resources || [],
          completionCriteria: 'Complete all sessions and quizzes',
          progressTracking: true,
          companyId: req.user.companyId || null,
          content: {
            isMandatory: true,
            sessions,
            objectives: moduleContent?.objectives || skills.map(s => `Master ${s} skills`),
            expectedOutcomes: moduleContent?.expectedOutcomes || skills.map(s => `Apply ${s} confidently in day-to-day ${jobRole} work`),
            roadmap,
            pathType: depth.pathType,
            dailyMinutes: depth.dailyMinutes,
            estimatedMinutesTotal: depth.dailyMinutes * sessions.length,
            milestones: [
              { at: 1, label: 'Journey started' },
              ...(sessions.length >= 4 ? [{ at: Math.ceil(sessions.length / 2), label: 'Halfway checkpoint' }] : []),
              { at: sessions.length, label: sessions.length > 1 ? 'Capstone & completion' : 'Completion' },
            ],
            assessmentSource: report.id,
            jobRole,
            assessmentGaps: skills,
            classification,
            score,
            startDate: startDate.toISOString(),
            endDate: endDate.toISOString(),
            contentGeneratedAt: new Date().toISOString(),
          },
        }, null);

        const moduleId = newModule?.id;
        if (!moduleId) {
          console.error('[auto-assign] Module creation returned no ID — possible DB schema issue. Check Supabase modules table.');
          await Reports.update(report.id, { moduleGenerationStatus: 'failed', moduleGenerationError: 'Module creation returned no ID' }).catch(() => {});
          await PendingModules.update(pmRecordId, { status: 'failed', error: 'Module creation returned no ID', updatedAt: new Date().toISOString() }).catch(() => {});
          return;
        }
        console.log(`[auto-assign] Module created: id=${moduleId}`);

        // 3. Generated status
        await Reports.update(report.id, { moduleGenerationStatus: 'generated', generatedModuleId: moduleId }).catch(() => {});
        await PendingModules.update(pmRecordId, { status: 'generated', moduleId, updatedAt: new Date().toISOString() }).catch(() => {});

        // Verify sessions were persisted — re-fetch and patch if content is empty
        try {
          const saved = await db.getModuleById(moduleId);
          const savedSessions = saved?.content?.sessions || saved?.sessions || [];
          if (savedSessions.length === 0 && sessions.length > 0) {
            console.warn(`[auto-assign] Sessions missing from saved module ${moduleId} — patching content`);
            await db.updateModule(moduleId, {
              content: {
                isMandatory: true,
                sessions,
                objectives: moduleContent?.objectives || skills.map(s => `Master ${s} skills`),
                assessmentSource: report.id,
                jobRole,
                assessmentGaps: skills,
                classification,
                score,
                startDate: startDate.toISOString(),
                endDate: endDate.toISOString(),
                contentGeneratedAt: new Date().toISOString(),
              },
            });
            console.log(`[auto-assign] Sessions patched for module ${moduleId}`);
          }
        } catch (verifyErr) {
          console.warn(`[auto-assign] Session verify failed for ${moduleId}:`, verifyErr.message);
        }

        // Deepen each day's content in the background, one day per call, so
        // every day gets its own full token budget instead of 1/Nth of a
        // single shared 8k response. Day-locking means day N is not reachable
        // until day N, so this lands long before anyone can open it.
        startDeepContentJob(moduleId, {
          moduleTitle,
          moduleDescription: moduleContent?.description || '',
          jobRole,
          jdContext,
          gaps: skills,
          difficulty: depth.difficulty,
        });

        // Create assignment — assigned_by MUST be null (not 'system') due to FK constraint
        await UserStore.createAssignment({
          type: 'module',
          assignable_id: moduleId,
          assignable_type: 'module',
          assigned_by: null,
          assigned_to_user: targetUserId,
          assigned_by_manager: null,
          priority: depth.priority,
          due_date: endDate.toISOString(),
          status: 'assigned',
          progress: 0,
          title: moduleTitle,
        });
        console.log(`[auto-assign] Assignment created for user=${targetUserId}`);

        // Create DataStore module_assignment record
        await ModuleAssignments.create({
          id: randomUUID(),
          moduleId,
          userId: targetUserId,
          isMandatory: true,
          assignedAt: startDate.toISOString(),
          assignedBy: null,
          status: 'assigned',
          assessmentReportId: report.id,
          startDate: startDate.toISOString(),
          endDate: endDate.toISOString(),
          dueDate: endDate.toISOString(),
        });

        // 4. Assigned status
        await Reports.update(report.id, { moduleGenerationStatus: 'assigned', generatedModuleId: moduleId }).catch(() => {});
        await PendingModules.update(pmRecordId, { status: 'assigned', moduleId, updatedAt: new Date().toISOString() }).catch(() => {});

        console.log(`[auto-assign] ✅ Complete — module "${moduleTitle}" assigned to user ${targetUserId}`);
      } catch (e) {
        console.error('[auto-assign] FAILED:', e.message);
        if (e.stack) console.error('[auto-assign] Stack:', e.stack.split('\n').slice(0, 5).join('\n'));
        await Reports.update(report.id, { moduleGenerationStatus: 'failed', moduleGenerationError: e.message }).catch(() => {});
        await PendingModules.update(pmRecordId, { status: 'failed', error: e.message, updatedAt: new Date().toISOString() }).catch(() => {});
      }
    });

    res.json({ success: true, data: { report, scoring }, error: null });
  } catch (e) {
    console.error('[POST /api/assessments/:id/submit]', e);
    res.status(500).json({ success: false, data: null, error: 'Failed to submit assessment' });
  }
});

/**
 * GET /api/assessments/:id/report
 * Get report for a specific assessment
 */
router.get('/:id/report', authenticate, async (req, res) => {
  try {
    const assessment = await Assessments.getById(req.params.id);
    if (!assessment) return res.status(404).json({ success: false, data: null, error: 'Not found' });

    const isPrivileged = ['admin', 'manager', 'superadmin'].includes(req.user.role);
    if (isPrivileged && !canAccessAssessment(req.user, assessment)) {
      return res.status(403).json({ success: false, data: null, error: 'Access denied' });
    }

    const allReports = await Reports.getAll();
    const filtered = isPrivileged
      ? allReports.filter(r => r.assessmentId === req.params.id)
      : allReports.filter(r => r.assessmentId === req.params.id && r.userId === req.user.userId);

    res.json({ success: true, data: filtered, error: null });
  } catch (e) {
    console.error('[assessments/:id/report] error:', e.message);
    res.status(500).json({ success: false, data: null, error: 'Failed to load report' });
  }
});

/**
 * PUT /api/assessments/:id
 * Update (admin/manager)
 */
router.put('/:id', authenticate, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const existing = await Assessments.getById(req.params.id);
    if (!existing) return res.status(404).json({ success: false, data: null, error: 'Not found' });
    if (!canAccessAssessment(req.user, existing)) {
      return res.status(403).json({ success: false, data: null, error: 'Access denied' });
    }

    // Tombstones change only through the dedicated endpoints, and a stale
    // full-roster PUT (question editor) must not bring back an employee whose
    // assignment was deleted in the meantime.
    const { removedAssignments: _ra, ...safeBody } = req.body || {};
    if (Array.isArray(safeBody.employeeAssignments)) {
      safeBody.employeeAssignments = safeBody.employeeAssignments.filter(ea => !isRemovedFromAssessment(existing, ea?.userId));
    }
    if (Array.isArray(safeBody.targetUsers)) {
      safeBody.targetUsers = safeBody.targetUsers.filter(id => !isRemovedFromAssessment(existing, id));
    }
    const updated = await Assessments.update(req.params.id, {
      ...safeBody,
      id: req.params.id,
      updatedAt: new Date().toISOString(),
    });

    res.json({ success: true, data: updated || existing, error: null });
  } catch (e) {
    console.error('[assessments PUT :id] error:', e.message);
    res.status(500).json({ success: false, data: null, error: 'Failed to update assessment' });
  }
});

/**
 * DELETE /api/assessments/:id
 * Delete (admin/manager)
 */
router.delete('/:id', authenticate, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const existing = await Assessments.getById(req.params.id);
    if (!existing) return res.status(404).json({ success: false, data: null, error: 'Not found' });
    if (!canAccessAssessment(req.user, existing)) {
      return res.status(403).json({ success: false, data: null, error: 'Access denied' });
    }
    if (req.user.role === 'manager') {
      // A manager may only delete an assessment whose roster is entirely their own team.
      const visible = await getVisibleEmployeeIds(req.user);
      const outside = (existing.employeeAssignments || []).filter(ea => !visible.has(ea.userId));
      if (outside.length > 0) {
        return res.status(403).json({ success: false, data: null, error: 'This assessment includes employees outside your team. Ask an admin to delete it, or delete individual employees from it.' });
      }
    }
    // Deleting a whole assessment is permanent: require an explicit confirmation flag.
    if (req.query?.confirm !== 'true' && req.body?.confirm !== true) {
      return res.status(400).json({ success: false, data: null, error: 'Deleting an assessment is permanent. Confirm the deletion to continue.' });
    }
    const removed = await deleteAssessmentCascade({ assessment: existing, actor: req.user });
    res.json({ success: true, data: { id: req.params.id, removed }, error: null });
  } catch (e) {
    console.error('[assessments DELETE :id] error:', e.message);
    res.status(500).json({ success: false, data: null, error: 'Failed to delete assessment' });
  }
});

export default router;
