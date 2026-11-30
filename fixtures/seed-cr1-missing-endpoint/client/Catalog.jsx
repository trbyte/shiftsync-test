export async function loadCatalog() {
    const products = await fetch("/api/products");
    // Seeded SE-01 / CR-1: no backend route serves /api/categories.
    const categories = await fetch("/api/categories");
    return { products, categories };
}
