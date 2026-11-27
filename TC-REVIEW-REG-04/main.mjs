import { runReviewReplay } from '../shared/review-replay.mjs';

await runReviewReplay(new URL('./case.json', import.meta.url));
