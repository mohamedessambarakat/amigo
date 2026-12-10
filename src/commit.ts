/** The commit types amigo accepts, as in `type: imperative summary`. */
const COMMIT_TYPES = ['feat', 'fix', 'refactor', 'docs', 'style', 'test', 'chore', 'perf', 'build', 'ci'];
const MAX_SUBJECT = 50;

/** The commit subject rule, worded for the briefs that tell crew members how to write theirs. */
export const SUBJECT_FORMAT = `"type: imperative summary" or "type(scope): imperative summary", at most ${MAX_SUBJECT} chars, type one of ${COMMIT_TYPES.join(', ')}`;
