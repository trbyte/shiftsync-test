import axios from "axios";
export const list = () => axios.get("/api/users");
export const one = (id) => axios.get(`/api/users/${id}`);
export const add = (u) => axios.post("/api/users", { name: u.name, emial: u.email });
export const ghost = () => fetch("/api/ghosts");
