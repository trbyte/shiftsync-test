export function saveNote(title) {
    // Seeded CR-4: 'content' feeds a NOT NULL column with no default, and the frontend never sends it.
    return fetch("/api/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
    });
}
