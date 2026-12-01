import axios from "axios";

export interface Product { id: number; name: string; price: number; in_stock: boolean }

export const listProducts = () => axios.get<Product[]>("/api/products").then((r) => r.data);
export const getProduct = (id: number) => axios.get<Product>(`/api/products/${id}`);
export const addProduct = (p: Omit<Product, "id" | "in_stock">) =>
    axios.post("/api/products", { name: p.name, price: p.price });
export const removeProduct = (id: number) => axios.delete(`/api/products/${id}`);
