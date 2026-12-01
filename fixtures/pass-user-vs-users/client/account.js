import axios from "axios";

export function me() {
    return fetch("/api/user");
}

export function directory() {
    return fetch("/api/users");
}

export function invite(email) {
    return axios.post("/api/users", { email });
}
