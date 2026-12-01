// GET * only serves GET: a POST to /api/users still gets CR-2, and a GET /api/userz is only noted.
export const a = () => fetch('/api/users', { method: 'POST', body: '{}' });
export const b = () => fetch('/api/userz');
