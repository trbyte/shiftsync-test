import axios from "axios";

export function loadProfile(userId) {
    // Seeded SE-01 / CR-3: backend route is /api/users/:id, frontend adds a /profile segment.
    return axios.get(`/api/users/${userId}/profile`);
}
