import axios from "axios";

export function updateProfile(displayName, bio) {
    return axios.post("/api/profile", { displayName, bio, theme: "dark" });
}

export async function loadFeed(setFeed) {
    const res = await fetch("/api/feed");
    const data = await res.json();
    // The whole response goes to a helper: which fields it reads is not visible here (D3).
    setFeed(data);
}

export async function loadReport() {
    const { data } = await axios.get("/api/report");
    return data.summary;
}
