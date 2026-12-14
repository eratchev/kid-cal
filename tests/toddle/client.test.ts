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

type Body = { operationName: string; variables: Record<string, any> };

function respond(json: unknown, status = 200): Response {
  return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
}

/** Answers like Toddle does for the synthetic child: TODO in two pages, COMPLETED in one. */
function toddle(body: Body): Response {
  if (body.operationName === 'getMergedChildren') return respond(fixture('merged-children'));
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
});
