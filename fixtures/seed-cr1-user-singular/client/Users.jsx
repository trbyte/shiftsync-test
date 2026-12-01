export function loadUser() {
    // Seeded SE-01 / CR-1: the backend only has /api/users (plural); /api/user is a real 404.
    return fetch("/api/user");
}
