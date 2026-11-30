import axios from "axios";
import { API_URL } from "./config";

const LOCAL_API = "http://localhost:5000";

export function listLocal() {
    return fetch("http://localhost:5000/api/items");
}

export function getRemote() {
    return fetch("https://api.example.com/api/items/42");
}

export function getById(id) {
    return axios.get(`${API_URL}/api/items/${id}`);
}

export function getByIdLocal(id) {
    return axios.get(`${LOCAL_API}/api/items/${id}`);
}

export function listVite() {
    return fetch(`${import.meta.env.VITE_API_URL}/api/items`);
}

export function createCra(name, price) {
    return axios.post(`${process.env.REACT_APP_API_URL}/api/items`, { name, price });
}
