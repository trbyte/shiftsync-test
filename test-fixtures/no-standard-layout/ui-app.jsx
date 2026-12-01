import React, { useEffect, useState } from "react";

export function WidgetApp() {
    const [widgets, setWidgets] = useState([]);

    useEffect(() => {
        // Valid: GET /api/widgets
        fetch("/api/widgets")
            .then((r) => r.json())
            .then(setWidgets);

        // Valid: GET /api/widgets/:id
        fetch("/api/widgets/1").then((r) => r.json());

        // Valid: POST /api/widgets
        fetch("/api/widgets", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Sprocket", price: 9.99 }),
        });

        // CR-1 seed: no /api/orders route exists on the backend
        fetch("/api/orders");
    }, []);

    return (
        <ul>
            {widgets.map((w) => (
                <li key={w.id}>{w.name} — ${w.price}</li>
            ))}
        </ul>
    );
}
