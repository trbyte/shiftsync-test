// A third-party API: out of scope (§3.2), noted, never matched against our routes.
export function charge() {
    return fetch("https://api.stripe.com/v1/charges", { method: "POST" });
}

// Our own backend on localhost: still validated, and it matches GET /api/items.
export function listItems() {
    return fetch("http://localhost:5000/api/items");
}
