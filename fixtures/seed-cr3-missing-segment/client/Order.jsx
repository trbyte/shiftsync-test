export function loadOrderItems(orderId) {
    // Seeded CR-3: frontend drops the trailing /items segment.
    return fetch(`/api/orders/${orderId}`);
}
