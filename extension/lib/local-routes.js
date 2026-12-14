import { validatePlaybook, webUrl } from '../core/playbook.js';
import { hasSignIn } from './logins.js';
import { convertForReview } from './review.js';

export const localRoutesKey = 'localPlaybookRoutes';
const tabSteps = ['open_tab', 'switch_tab', 'close_tab'];

export function reviewRoute(recording) {
  if (recording.routeError) throw new Error(recording.routeError);
  if (hasSignIn(recording)) throw new Error('Sign in before recording a multi-tab walkthrough.');
  const steps = [];
  const report = [];
  let start = 0;
  while (start < recording.steps.length) {
    const first = recording.steps[start];
    if (tabSteps.includes(first.type)) {
      steps.push(first);
      start++;
      continue;
    }
    let end = start + 1;
    while (end < recording.steps.length && recording.steps[end].tab === first.tab &&
        !tabSteps.includes(recording.steps[end].type)) end++;
    // The provider converter requires at least one output. A final wait keeps a
    // segment containing only dropped actions valid and is removed from the route.
    const sentinel = { type: 'waitForElement', selectors: [['html']] };
    const converted = convertForReview({ steps: [...recording.steps.slice(start, end), sentinel] });
    steps.push(...converted.steps.slice(0, -1).map(step => ({ ...step, tab: first.tab })));
    report.push(...converted.report.slice(0, -1).map(line => line
      .replace(/^\d+\. /, `Tab ${first.tab + 1} · `)
      .replace(/(?: — )?Warning: MIA.s cloud browser may not reach this private URL\./, '')));
    start = end;
  }
  return { steps, report };
}

export function validateRoute(route) {
  if (!Array.isArray(route?.steps) || route.steps.length > 50 ||
      route.steps[0]?.type !== 'open' || route.steps[0]?.tab !== 0) {
    throw new Error('A local route must start in tab 1 and have at most 50 steps.');
  }
  const actions = [];
  const closed = new Set();
  let nextTab = 1;
  for (const step of route.steps) {
    if (!Number.isSafeInteger(step?.tab) || step.tab < 0 || step.tab >= nextTab) {
      throw new Error('A local route references a tab before it opens.');
    }
    if (closed.has(step.tab)) throw new Error('A local route uses a tab after closing it.');
    if (step.type === 'close_tab') {
      closed.add(step.tab);
    } else if (step.type === 'open_tab') {
      if (step.child !== nextTab || !webUrl(step.url) || typeof step.selector !== 'string' || !step.selector.trim()) {
        throw new Error('A local route has an invalid link to a new tab.');
      }
      nextTab++;
    } else if (step.type === 'login') {
      throw new Error('Sign in before recording a multi-tab walkthrough.');
    } else if (step.type !== 'switch_tab') {
      actions.push(step);
    }
  }
  if (nextTab === 1) throw new Error('A multi-tab route must open a second tab.');
  validatePlaybook({ name: route.name, description: route.description, steps: actions });
  return route;
}
