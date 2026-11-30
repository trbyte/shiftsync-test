import axios from "axios";

export function publish(draft) {
    // Seeded CR-4: the handler never reads 'published'.
    return axios.post("/api/posts", { title: draft.title, content: draft.content, published: true });
}
