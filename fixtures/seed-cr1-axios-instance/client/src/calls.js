import http from "./http";
export const a = () => http.get("/tasks");
// typo: the route is /api/tasks
export const b = () => http.get("/taks");
