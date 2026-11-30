export function signup(form) {
    // Seeded CR-4: 'nmae' is a typo; the handler reads 'name'.
    return fetch("/api/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nmae: form.name, email: form.email }),
    });
}
