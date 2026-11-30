import axios from "axios";
export async function load(id) {
    await axios.get("/api/users");
    await axios.get(`/api/users/${id}`);
    await fetch("/api/admin/reports/daily");
}
