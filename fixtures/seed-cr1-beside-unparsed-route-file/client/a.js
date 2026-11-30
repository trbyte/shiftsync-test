// Calls under /api/users may be answered by a route file the tool cannot parse (decorator routing): skipped, noted.
export const listUsers = () => fetch("/api/users");
export const getUser = (id) => fetch(`/api/users/${id}`);
export const health = () => fetch("/api/health");
export const ghosts = () => fetch("/api/ghosts");
