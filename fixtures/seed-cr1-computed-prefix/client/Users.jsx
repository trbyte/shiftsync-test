export const list = () => fetch("/api/v2/users");
export const old = () => fetch("/api/v1/users"); // the API moved to v2
