export function loadProducts(render) {
    return fetch("/api/products")
        .then((r) => r.json())
        // Seeded XR-1: products has no 'discount' column, so SELECT * can never return it.
        .then((products) => render(products.map((p) => `${p.name}: ${p.price} (-${p.discount})`)));
}
