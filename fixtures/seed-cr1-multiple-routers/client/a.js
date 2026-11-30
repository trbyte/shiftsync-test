export const a = () => fetch('/api/posts');
export const b = () => fetch('/v2/tags');
// notes are mounted under /v2, not /api
export const c = () => fetch('/api/notes');
