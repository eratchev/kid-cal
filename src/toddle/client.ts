import { convert } from 'html-to-text';
import { z } from 'zod';
import { getConfig } from '../config.js';
import { getLogger } from '../logger.js';
import type { ToddleAssignment, ToddleCriterion, ToddleGrade, ToddleKind, ToddleStatus } from '../types.js';
import { ToddleError } from './errors.js';
import type { ToddleRead, ToddleReader } from './runner.js';
import { readSession } from './session.js';
import type { ToddleSession } from './session.js';

/** Per-request bound, inside the runner's overall limit. */
const REQUEST_TIMEOUT_MS = 30_000;

/** The page size the Toddle web app itself uses. */
const PAGE_SIZE = 10;

/**
 * Guard against a server that never stops reporting another page (a repeated cursor is caught
 * separately). Completed work grows all year, so this allows ~2000 items per status — several
 * times a school year's worth — while staying inside the digest step's time limit.
 */
const MAX_PAGES = 200;

/*
 * Toddle has no public parent API. These are trimmed copies of the queries web.toddleapp.com
 * sends for a parent's "To-dos" page, asking only for the fields the digest uses. If Toddle
 * changes them, reads fail as `unexpected_response` and the parent is told the next slot.
 */
const CHILDREN_QUERY = `query getMergedChildren($id: ID!, $type: ENTITY_TYPE_ENUM!) {
  node(id: $id, type: $type) {
    id
    ... on FamilyMember {
      children {
        id
        curriculumPrograms { id }
        allCourses { id academicYears { id } curriculumProgram { id } }
        academicYears(filters: {archivalState: ACTIVE}) { id isCurrentAcademicYear }
      }
    }
  }
}`;

const TASKS_QUERY = `query getStudentTasks($userId: ID!, $studentIds: [ID!], $filters: TaskFilter, $first: Int, $after: String, $type: ENTITY_TYPE_ENUM!) {
  node(id: $userId, type: $type) {
    id
    ... on FamilyMember {
      tasks(filters: $filters, first: $first, after: $after, studentIds: $studentIds) {
        pageInfo { hasNextPage endCursor }
        edges {
          itemType
          item {
            id
            ... on StudentAssignment {
              status
              assignment {
                deadline
                isStudentSubmissionEnabled
                course { title }
                content {
                  ... on Assessment { title { value } }
                  ... on AssignmentResource { label }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

/*
 * The same To-dos list, completed work only, with each item's evaluation. Toddle's own pages load
 * grades one assignment at a time; asking for them on this list costs one request per page instead.
 * Kept apart from TASKS_QUERY so a change to grade fields fails the grade read, never the digest.
 * Objective levels (1–8) are ratings whose element id names one of the assessment's objectives.
 */
const GRADES_QUERY = `query getStudentTasks($userId: ID!, $studentIds: [ID!], $filters: TaskFilter, $first: Int, $after: String, $type: ENTITY_TYPE_ENUM!) {
  node(id: $userId, type: $type) {
    id
    ... on FamilyMember {
      tasks(filters: $filters, first: $first, after: $after, studentIds: $studentIds) {
        pageInfo { hasNextPage endCursor }
        edges {
          itemType
          item {
            id
            ... on StudentAssignment {
              status
              submissions {
                edges {
                  evaluations {
                    isEvaluated
                    isSharedWithStudent
                    ibPYPElementRatings { ibPYPElementId ibPYPElementType value isDeleted academicCriteriaValue { label } }
                    elementRemarks { message isDeleted }
                  }
                }
              }
              assignment {
                course { title }
                content {
                  ... on Assessment {
                    title { value }
                    fields(uids: ["objectivesMYP"]) {
                      resolvedMinimalTree { ... on ResolvedFieldPlannerElementSet { nodes { id label } } }
                    }
                  }
                  ... on AssignmentResource { label }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

const childrenSchema = z.object({
  node: z.object({
    children: z.array(z.object({
      id: z.string(),
      curriculumPrograms: z.array(z.object({ id: z.string() })),
      allCourses: z.array(z.object({
        id: z.string(),
        academicYears: z.array(z.object({ id: z.string() })),
        curriculumProgram: z.object({ id: z.string() }).nullable(),
      })),
      academicYears: z.array(z.object({ id: z.string(), isCurrentAcademicYear: z.boolean().nullable() })),
    })),
  }),
});

const tasksSchema = z.object({
  node: z.object({
    tasks: z.object({
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      edges: z.array(z.object({
        itemType: z.string(),
        item: z.object({
          id: z.string(),
          status: z.string().nullish(),
          assignment: z.object({
            deadline: z.string().nullish(),
            isStudentSubmissionEnabled: z.boolean().nullish(),
            course: z.object({ title: z.string().nullish() }).nullish(),
            content: z.object({
              title: z.object({ value: z.string().nullish() }).nullish(),
              label: z.string().nullish(),
            }).nullish(),
          }).nullish(),
        }).nullable(),
      })),
    }),
  }),
});

const gradesSchema = z.object({
  node: z.object({
    tasks: z.object({
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      edges: z.array(z.object({
        itemType: z.string(),
        item: z.object({
          id: z.string(),
          submissions: z.object({
            edges: z.array(z.object({
              evaluations: z.object({
                isEvaluated: z.boolean().nullish(),
                isSharedWithStudent: z.boolean().nullish(),
                ibPYPElementRatings: z.array(z.object({
                  ibPYPElementId: z.string().nullish(),
                  ibPYPElementType: z.string().nullish(),
                  value: z.string().nullish(),
                  isDeleted: z.boolean().nullish(),
                  academicCriteriaValue: z.object({ label: z.string().nullish() }).nullish(),
                })).nullish(),
                elementRemarks: z.array(z.object({
                  message: z.string().nullish(),
                  isDeleted: z.boolean().nullish(),
                })).nullish(),
              }).nullish(),
            })),
          }).nullish(),
          assignment: z.object({
            course: z.object({ title: z.string().nullish() }).nullish(),
            content: z.object({
              title: z.object({ value: z.string().nullish() }).nullish(),
              label: z.string().nullish(),
              fields: z.array(z.object({
                resolvedMinimalTree: z.object({
                  nodes: z.array(z.object({ id: z.string(), label: z.string().nullish() })).nullish(),
                }).nullish(),
              })).nullish(),
            }).nullish(),
          }).nullish(),
        }).nullable(),
      })),
    }),
  }),
});

type TaskEdge = z.infer<typeof tasksSchema>['node']['tasks']['edges'][number];
type GradeEdge = z.infer<typeof gradesSchema>['node']['tasks']['edges'][number];

/** One page of the To-dos list, whatever fields a query asks for on each item. */
interface TaskPage<E> {
  node: { tasks: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; edges: E[] } };
}

/** Which child, school year, program and courses the parent's To-dos page shows. */
interface ReadScope {
  childId: string;
  academicYearId: string;
  curriculumProgramIds: string[];
  courseIds: string[];
}

/** Error codes and messages that mean "this sign-in is no longer accepted". */
const AUTH_ERROR = /unauthenticated|unauthori[sz]ed|forbidden|not authori[sz]ed|not authenticated|(?:invalid|expired|missing)[\s_-]*(?:auth\w*[\s_-]*)?(?:token|jwt)|(?:token|jwt)[\s_-]*(?:(?:is|has)\s+)?(?:been\s+)?(?:invalid|expired|malformed)/i;

export class ToddleClient implements ToddleReader {
  constructor(private readonly sessionPath: string) {}

  async readAssignments(signal: AbortSignal): Promise<ToddleRead> {
    // Read on every run, so a token saved by `npm run toddle:token` applies without a restart.
    const session = readSession(this.sessionPath);
    const scope = await this.readScope(session, signal);

    const byId = new Map<string, ToddleAssignment>();
    for (const completionStatus of ['TODO', 'COMPLETED'] as const) {
      for (const edge of await this.readTasks(session, scope, completionStatus, TASKS_QUERY, tasksSchema, signal)) {
        const assignment = toAssignment(edge, completionStatus);
        if (assignment) byId.set(assignment.toddleId, assignment);
      }
    }
    return { assignments: [...byId.values()], sessionExpiresAt: session.expiresAt };
  }

  /**
   * Graded work the student can see, read separately from `readAssignments`. Any failure rejects
   * the whole read: a partial list would look like grades that vanished, or old grades as new.
   */
  async readGrades(signal: AbortSignal): Promise<ToddleGrade[]> {
    const session = readSession(this.sessionPath);
    const scope = await this.readScope(session, signal);
    const edges = await this.readTasks(session, scope, 'COMPLETED', GRADES_QUERY, gradesSchema, signal);
    return edges.map(toGrade).filter((g): g is ToddleGrade => g !== null);
  }

  private async readScope(session: ToddleSession, signal: AbortSignal): Promise<ReadScope> {
    const data = await this.query(session, 'getMergedChildren', CHILDREN_QUERY,
      { id: session.userId, type: 'FAMILY_MEMBER' }, childrenSchema, signal);

    const children = data.node.children;
    if (children.length === 0) throw new ToddleError('unexpected_response');
    if (children.length > 1) {
      getLogger().warn({ children: children.length }, 'Toddle account has several children; reading the first only');
    }
    const child = children[0]!;
    const academicYearId = child.academicYears.find((y) => y.isCurrentAcademicYear)?.id;
    if (!academicYearId) throw new ToddleError('unexpected_response');

    const curriculumProgramIds = child.curriculumPrograms.map((p) => p.id);
    const courseIds = child.allCourses
      .filter((c) => c.academicYears.some((y) => y.id === academicYearId)
        && c.curriculumProgram !== null && curriculumProgramIds.includes(c.curriculumProgram.id))
      .map((c) => c.id);

    return { childId: child.id, academicYearId, curriculumProgramIds, courseIds };
  }

  private async readTasks<E>(
    session: ToddleSession,
    scope: ReadScope,
    completionStatus: 'TODO' | 'COMPLETED',
    query: string,
    schema: z.ZodType<TaskPage<E>>,
    signal: AbortSignal,
  ): Promise<E[]> {
    const edges: E[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await this.query(session, 'getStudentTasks', query, {
        userId: session.userId,
        type: 'FAMILY_MEMBER',
        studentIds: [scope.childId],
        first: PAGE_SIZE,
        ...(after ? { after } : {}),
        filters: {
          completionStatus,
          academicYearId: scope.academicYearId,
          courseIds: scope.courseIds,
          curriculumProgramIds: scope.curriculumProgramIds,
          entityTypes: ['STUDENT_ASSIGNMENT'],
          // Mirrors the web app: IB Diploma personal-project and extended-essay deadlines are
          // tracked elsewhere in Toddle.
          excludedAssessmentTypes: ['dp_pa', 'dp_ep'],
          searchText: '',
          projectGroupIds: [],
        },
      }, schema, signal);

      const { edges: pageEdges, pageInfo } = data.node.tasks;
      edges.push(...pageEdges);
      if (!pageInfo.hasNextPage) return edges;
      if (!pageInfo.endCursor || pageInfo.endCursor === after) throw new ToddleError('unexpected_response');
      after = pageInfo.endCursor;
    }
    throw new ToddleError('unexpected_response');
  }

  /** One GraphQL call. Every failure becomes a ToddleError whose message carries no response data. */
  private async query<T>(
    session: ToddleSession,
    operationName: string,
    query: string,
    variables: Record<string, unknown>,
    schema: z.ZodType<T>,
    signal: AbortSignal,
  ): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`https://${session.region}-production-apis.toddleapp.com/graphql`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: session.authorization,
          origin: 'https://web.toddleapp.com',
          'x-tod-source': 'WEB',
          'x-tod-lang': 'en',
        },
        body: JSON.stringify({ operationName, query, variables }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
    } catch (error) {
      // The run's limit or this request's own limit: either way Toddle took too long.
      const timedOut = signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
      throw new ToddleError(timedOut ? 'timeout' : 'network');
    }

    if (response.status === 401 || response.status === 403) throw new ToddleError('auth');
    if (response.status >= 500) throw new ToddleError('network');
    if (!response.ok) throw new ToddleError('unexpected_response');

    let body: { data?: unknown; errors?: { message?: unknown; extensions?: { code?: unknown } }[] };
    try {
      body = await response.json();
    } catch {
      throw new ToddleError(signal.aborted ? 'timeout' : 'unexpected_response');
    }

    if (Array.isArray(body.errors) && body.errors.length > 0) {
      const isAuth = body.errors.some((e) => AUTH_ERROR.test(`${e.extensions?.code ?? ''} ${e.message ?? ''}`));
      if (!isAuth) {
        // The operation name only: messages can echo field values back.
        getLogger().warn({ operationName, errors: body.errors.length }, 'Toddle returned GraphQL errors');
      }
      throw new ToddleError(isAuth ? 'auth' : 'unexpected_response');
    }

    const parsed = schema.safeParse(body.data);
    if (!parsed.success) {
      getLogger().warn({ operationName, issues: parsed.error.issues.map((i) => i.path.join('.')) }, 'Toddle response had an unexpected shape');
      throw new ToddleError('unexpected_response');
    }
    return parsed.data;
  }
}

/** One task edge as an assignment, or null when it is not a student assignment. */
function toAssignment(edge: TaskEdge, completionStatus: 'TODO' | 'COMPLETED'): ToddleAssignment | null {
  if (edge.itemType !== 'STUDENT_ASSIGNMENT' || !edge.item) return null;
  const { item } = edge;
  const assignment = item.assignment;

  let status: ToddleStatus;
  if (completionStatus === 'COMPLETED') status = 'completed';
  else status = item.status === 'OVERDUE' ? 'overdue' : 'pending';

  // Toddle says whether the teacher expects an online hand-in. When it does not, the work is
  // done or handed in in class (paper, presentation, quiz) — the case parents most want to hide.
  const submissionEnabled = assignment?.isStudentSubmissionEnabled;
  const kind: ToddleKind = submissionEnabled === true ? 'online_submission'
    : submissionEnabled === false ? 'in_class'
      : 'unclear';

  return {
    toddleId: item.id,
    title: assignment?.content?.title?.value || assignment?.content?.label || '(untitled)',
    className: assignment?.course?.title || '(no class)',
    dueDate: assignment?.deadline ?? null,
    status,
    kind,
  };
}

/** "Objective B: Inquiring and designing" → "B"; anything else is kept as Toddle wrote it. */
const OBJECTIVE_LETTER = /^(?:objective|criterion)\s+([A-Z])\b/i;

/** One completed task as graded work, or null when it is not graded or not yet shared with the student. */
function toGrade(edge: GradeEdge): ToddleGrade | null {
  if (edge.itemType !== 'STUDENT_ASSIGNMENT' || !edge.item) return null;
  const { item } = edge;
  // The latest submission's evaluation, and only once the teacher has released it.
  const evaluation = (item.submissions?.edges ?? []).map((s) => s.evaluations).filter((e) => e?.isEvaluated).at(-1);
  if (!evaluation?.isSharedWithStudent) return null;

  const content = item.assignment?.content;
  const objectiveNames = new Map(
    (content?.fields ?? []).flatMap((f) => f.resolvedMinimalTree?.nodes ?? []).map((n) => [n.id, n.label ?? '']),
  );

  const criteria: ToddleCriterion[] = [];
  for (const rating of evaluation.ibPYPElementRatings ?? []) {
    if (rating.isDeleted) continue;
    const level = rating.academicCriteriaValue?.label ?? rating.value;
    if (!level) continue;
    let label: string;
    if (rating.ibPYPElementType === 'SCORE') {
      label = 'Score';
    } else {
      const name = objectiveNames.get(rating.ibPYPElementId ?? '')?.trim();
      label = name ? (OBJECTIVE_LETTER.exec(name)?.[1]?.toUpperCase() ?? name) : 'Level';
    }
    criteria.push({ label, level });
  }
  // A stable order, so the same grade always fingerprints the same way.
  criteria.sort((a, b) => a.label.localeCompare(b.label) || a.level.localeCompare(b.level));

  const comment = (evaluation.elementRemarks ?? [])
    .filter((r) => !r.isDeleted && r.message)
    .map((r) => plainText(r.message!))
    .filter(Boolean)
    .join('\n');

  return {
    toddleId: item.id,
    title: content?.title?.value || content?.label || '(untitled)',
    className: item.assignment?.course?.title || '(no class)',
    criteria,
    comment: comment || null,
  };
}

/** Teacher rich text as one tidy line of plain text, so markup-only edits do not look like changes. */
function plainText(html: string): string {
  return convert(html, { wordwrap: false, selectors: [{ selector: 'a', options: { ignoreHref: true } }] })
    .replace(/\s+/g, ' ')
    .trim();
}

/** The Toddle reader the daemon uses, or null when the digest is not enabled. */
export function createToddleReader(): ToddleReader | null {
  const config = getConfig();
  return config.TODDLE_ENABLED ? new ToddleClient(config.TODDLE_SESSION_PATH) : null;
}
