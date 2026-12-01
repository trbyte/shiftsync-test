import axios from "axios";
// The base comes from the environment, so it is unknown: calls match routes by their trailing segments.
const baseURL = import.meta.env.VITE_BACKEND || "http://localhost:3000/api";
const client = axios.create({ baseURL, withCredentials: true });
export default client;
