import axios from "axios";

// The backend lives outside the scanned folders: endpoint checks are skipped, never flagged.
export function listUsers() {
    return fetch("/api/users");
}

export function createUser(email) {
    return axios.post("/api/users", { email });
}
