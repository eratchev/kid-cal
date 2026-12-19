import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({ LOG_LEVEL: 'error', TODDLE_ENABLED: true, TODDLE_SESSION_PATH: '/unused' }),
}));
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));

import { ToddleClient } from '../../src/toddle/client.js';
import { saveSession } from '../../src/toddle/session.js';
import { ToddleError } from '../../src/toddle/errors.js';
import { makeToken } from './helpers.js';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../fixtures/toddle/${name}.json`, import.meta.url), 'utf8'));


const TOKEN = makeToken({ id: '1001', ut: 'parent', region: 'us-east-1', exp: Math.floor(Date.UTC(2027, 11, 14) / 1000) });

type Body = { operationName: string; query: string; variables: Record<string, any> };

function respond(json: unknown, status = 200): Response {
  return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
}

/** Answers like Toddle does for the synthetic child: TODO in two pages, COMPLETED in one. */
function toddle(body: Body): Response {
  if (body.operationName === 'getMergedChildren') return respond(fixture('merged-children'));
  // The grade read: completed work with its evaluations, in two pages.
  if (body.query.includes('evaluations')) {
    return respond(fixture(body.variables.after === 'g-cursor-2' ? 'grades-page2' : 'grades-page1'));
  }
  const status = body.variables.filters.completionStatus;
  if (status === 'COMPLETED') return respond(fixture('tasks-completed'));
  return respond(fixture(body.variables.after === 'cursor-2' ? 'tasks-todo-page2' : 'tasks-todo-page1'));
}

describe('ToddleClient', () => {
  let dir: string;
  let path: string;
  let fetchMock: ReturnType<typeof vi.fn>;
  const signal = () => AbortSignal.timeout(5000);
  const bodies = (): Body[] => fetchMock.mock.calls.map((c) => JSON.parse(c[1].body));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'toddle-client-'));
    path = join(dir, 'kid-cal.toddle-session');
    saveSession(path, TOKEN, new Date('2026-12-17T00:00:00Z'));
    fetchMock = vi.fn(async (_url: string, init: RequestInit) => toddle(JSON.parse(String(init.body))));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads every assignment, in every status, across pages', async () => {
    const read = await new ToddleClient(path).readAssignments(signal());

    expect(read.sessionExpiresAt).toEqual(new Date(Date.UTC(2027, 11, 14)));
    expect(read.assignments.map((a) => [a.toddleId, a.status])).toEqual([
      ['sa-1', 'overdue'], ['sa-2', 'overdue'], ['sa-3', 'pending'], ['sa-4', 'pending'],
      ['sa-5', 'completed'], ['sa-6', 'completed'],
    ]);
  });

  it('maps titles, classes, deadlines and kinds from Toddle fields', async () => {
    const { assignments } = await new ToddleClient(path).readAssignments(signal());
    const byId = new Map(assignments.map((a) => [a.toddleId, a]));

    expect(byId.get('sa-1')).toEqual({
      toddleId: 'sa-1', title: 'Persuasive essay draft', className: 'English 7',
      dueDate: '2026-12-10T20:00:00.000Z', status: 'overdue', kind: 'online_submission',
    });
    expect(byId.get('sa-2')).toMatchObject({ kind: 'in_class' });
    expect(byId.get('sa-4')?.title).toBe('Reading log week 15');
  });

  it('asks only for this school year and this program, for the one child, as the parent', async () => {
    await new ToddleClient(path).readAssignments(signal());

    const [children, ...tasks] = bodies();
    expect(children.variables).toEqual({ id: '1001', type: 'FAMILY_MEMBER' });
    for (const t of tasks) {
      expect(t.variables).toMatchObject({ userId: '1001', type: 'FAMILY_MEMBER', studentIds: ['2001'] });
      expect(t.variables.filters).toMatchObject({
        academicYearId: 'year-2026',
        curriculumProgramIds: ['prog-myp'],
        courseIds: ['course-eng', 'course-math', 'course-sci'],
        entityTypes: ['STUDENT_ASSIGNMENT'],
      });
    }
    expect(tasks.map((t) => [t.variables.filters.completionStatus, t.variables.after ?? null])).toEqual([
      ['TODO', null], ['TODO', 'cursor-2'], ['COMPLETED', null],
    ]);
  });

  it('sends the saved sign-in to the region-specific API host, as the web app does', async () => {
    await new ToddleClient(path).readAssignments(signal());

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://us-east-1-production-apis.toddleapp.com/graphql');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ authorization: TOKEN, 'x-tod-source': 'WEB', 'content-type': 'application/json' });
  });

  it('reports a missing session as a sign-in problem without calling Toddle', async () => {
    rmSync(path);
    await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('auth'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([401, 403])('reports HTTP %i as a sign-in problem', async (status) => {
    fetchMock.mockResolvedValueOnce(respond({ message: 'Unauthorized' }, status));
    await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('auth'));
  });

  it('reports a GraphQL authentication error as a sign-in problem', async () => {
    fetchMock.mockResolvedValueOnce(respond({ errors: [{ message: 'Not authenticated', extensions: { code: 'UNAUTHENTICATED' } }] }));
    await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('auth'));
  });

  it('reports other GraphQL errors and odd shapes as an unexpected response', async () => {
    fetchMock.mockResolvedValueOnce(respond({ errors: [{ message: 'Cannot query field "tasks"' }] }));
    await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('unexpected_response'));

    fetchMock.mockResolvedValueOnce(respond({ data: { node: { children: 'nope' } } }));
    await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('unexpected_response'));
  });

  it('reports a parent with no linked child, or no current school year, as an unexpected response', async () => {
    fetchMock.mockResolvedValueOnce(respond({ data: { node: { id: '1001', children: [] } } }));
    await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('unexpected_response'));

    const noYear = fixture('merged-children');
    noYear.data.node.children[0].academicYears.forEach((y: { isCurrentAcademicYear: boolean }) => { y.isCurrentAcademicYear = false; });
    fetchMock.mockResolvedValueOnce(respond(noYear));
    await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('unexpected_response'));
  });

  it('reports server errors and dropped connections as network problems', async () => {
    fetchMock.mockResolvedValueOnce(new Response('busy', { status: 503 }));
    await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('network'));

    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('network'));
  });

  it('stops paging and fails when Toddle keeps saying there is another page', async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Body;
      if (body.operationName === 'getMergedChildren') return respond(fixture('merged-children'));
      return respond(fixture('tasks-todo-page1'));
    });

    await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('unexpected_response'));
    expect(fetchMock.mock.calls.length).toBeLessThan(60);
  });

  it('passes the abort signal to every request', async () => {
    const controller = new AbortController();
    controller.abort();
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      return respond({});
    });

    await expect(new ToddleClient(path).readAssignments(controller.signal)).rejects.toEqual(new ToddleError('timeout'));
  });

  it('reports a request that hits its own time limit as a timeout', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'));
    await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('timeout'));
  });

  it('falls back to safe labels when Toddle leaves fields out, and skips non-assignments', async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Body;
      if (body.operationName === 'getMergedChildren') return respond(fixture('merged-children'));
      const edges = body.variables.filters.completionStatus === 'TODO' ? [
        { itemType: 'STUDENT_ASSIGNMENT', item: { id: 'bare', status: 'OVERDUE', assignment: { deadline: null, isStudentSubmissionEnabled: null, course: null, content: null } } },
        { itemType: 'PROJECT_DEADLINE', item: { id: 'project' } },
        { itemType: 'STUDENT_ASSIGNMENT', item: null },
      ] : [];
      return respond({ data: { node: { tasks: { pageInfo: { hasNextPage: false, endCursor: null }, edges } } } });
    });

    const { assignments } = await new ToddleClient(path).readAssignments(signal());

    expect(assignments).toEqual([{
      toddleId: 'bare', title: '(untitled)', className: '(no class)', dueDate: null, status: 'overdue', kind: 'unclear',
    }]);
  });

  it('does not mistake a GraphQL error that merely mentions a token for a sign-in problem', async () => {
    fetchMock.mockResolvedValueOnce(respond({ errors: [{ message: 'Syntax Error: Unexpected token "}"' }] }));
    await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('unexpected_response'));
  });

  it.each(['jwt expired', 'Token has expired', 'invalid-jwt', 'JWTExpired', 'Not authorized to access getStudentTasks'])(
    'reports %j as a sign-in problem',
    async (message) => {
      fetchMock.mockResolvedValueOnce(respond({ errors: [{ message }] }));
      await expect(new ToddleClient(path).readAssignments(signal())).rejects.toEqual(new ToddleError('auth'));
    },
  );

  describe('readGrades', () => {
    it('returns released graded work with criteria in label order and plain-text comments', async () => {
      const grades = await new ToddleClient(path).readGrades(signal());
      const byId = new Map(grades.map((g) => [g.toddleId, g]));

      expect(byId.get('g-1')).toEqual({
        toddleId: 'g-1', title: 'Unit 2 test: forces', className: 'Sciences 7',
        criteria: [{ label: 'B', level: '6' }, { label: 'C', level: '7' }],
        comment: 'Clear method. Check your units.',
      });
    });

    it('leaves out work that is not graded yet or not shared with the student', async () => {
      const ids = (await new ToddleClient(path).readGrades(signal())).map((g) => g.toddleId);
      expect(ids).toEqual(['g-1', 'g-3', 'g-4', 'g-5', 'g-7', 'g-8']);
    });

    it('shows a plain score as a score, and checklist grading as no level at all', async () => {
      const byId = new Map((await new ToddleClient(path).readGrades(signal())).map((g) => [g.toddleId, g]));
      expect(byId.get('g-3')?.criteria).toEqual([{ label: 'Score', level: '16' }]);
      expect(byId.get('g-4')).toMatchObject({ criteria: [], comment: null });
    });

    it('ignores deleted ratings, and labels a level whose objective Toddle did not name', async () => {
      const byId = new Map((await new ToddleClient(path).readGrades(signal())).map((g) => [g.toddleId, g]));
      expect(byId.get('g-5')?.criteria).toEqual([{ label: 'D', level: '4' }]);
      expect(byId.get('g-7')).toMatchObject({ title: 'Map skills worksheet', criteria: [{ label: 'Level', level: '8' }] });
    });

    it('uses the latest evaluated submission, and joins its live remarks, skipping deleted ones', async () => {
      const byId = new Map((await new ToddleClient(path).readGrades(signal())).map((g) => [g.toddleId, g]));
      expect(byId.get('g-8')).toMatchObject({
        criteria: [{ label: 'B', level: '5' }],
        comment: 'Good structure.\nCite one more source.',
      });
    });

    it('lists an item once when the list shifts and repeats it on the next page', async () => {
      const page2 = fixture('grades-page2');
      page2.data.node.tasks.edges.push(fixture('grades-page1').data.node.tasks.edges[0]);
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Body;
        return body.variables.after === 'g-cursor-2' ? respond(page2) : toddle(body);
      });

      const ids = (await new ToddleClient(path).readGrades(signal())).map((g) => g.toddleId);
      expect(ids.filter((id) => id === 'g-1')).toHaveLength(1);
    });

    it('reads completed work only, in the same scope as the digest, page by page', async () => {
      await new ToddleClient(path).readGrades(signal());

      const grades = bodies().filter((b) => b.query.includes('evaluations'));
      expect(grades.map((b) => [b.variables.filters.completionStatus, b.variables.after ?? null])).toEqual([
        ['COMPLETED', null], ['COMPLETED', 'g-cursor-2'],
      ]);
      expect(grades[0].variables.filters).toMatchObject({ academicYearId: 'year-2026', courseIds: ['course-eng', 'course-math', 'course-sci'] });
    });

    it('keeps grade fields out of the digest read, so a grade-field change cannot break the digest', async () => {
      await new ToddleClient(path).readAssignments(signal());
      expect(bodies().some((b) => b.query.includes('evaluations'))).toBe(false);
    });

    it('fails the whole read, without echoing Toddle text, when a grade page is rejected', async () => {
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Body;
        if (body.variables.after === 'g-cursor-2') return respond({ errors: [{ message: 'Cannot query field "evaluations" on secret text' }] });
        return toddle(body);
      });
      const error = await new ToddleClient(path).readGrades(signal()).catch((e: unknown) => e);
      expect(error).toEqual(new ToddleError('unexpected_response'));
      expect(String((error as Error).message)).not.toContain('secret');
    });

    it('reports a rejected sign-in on the grade read as a sign-in problem', async () => {
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Body;
        return body.query.includes('evaluations') ? respond({ message: 'Unauthorized' }, 401) : toddle(body);
      });
      await expect(new ToddleClient(path).readGrades(signal())).rejects.toEqual(new ToddleError('auth'));
    });
  });
});
