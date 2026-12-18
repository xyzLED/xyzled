import { solve } from './core/sfm';
import type { CapturedView, SolveOptions } from './core/types';

self.onmessage = (e: MessageEvent<{ views: CapturedView[]; options: SolveOptions }>) => {
  try {
    const res = solve(e.data.views, e.data.options, (s) => self.postMessage({ type: 'log', text: s }));
    self.postMessage({ type: 'result', result: res });
  } catch (err) {
    self.postMessage({ type: 'error', text: String((err as Error)?.stack ?? err) });
  }
};
