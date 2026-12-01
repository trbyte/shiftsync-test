import pool from "../db";

export enum Sort { ByName = "name", ByPrice = "price" }

export interface NewProduct { name: string; price: number }

abstract class Repository<T> {
    protected abstract readonly table: string;
    abstract findAll(): Promise<T[]>;
}

export class ProductService extends Repository<{ id: number; name: string }> implements Iterable<number> {
    protected readonly table = "products";
    private cache?: Map<number, string>;
    private ready!: boolean;

    constructor(private readonly limit: number = 50) {
        super();
    }

    *[Symbol.iterator](): Iterator<number> {}

    async findAll() {
        const { rows } = await pool.query<{ id: number; name: string }>("SELECT id, name FROM products ORDER BY name LIMIT $1", [this.limit]);
        return rows;
    }

    async findOne(id: number) {
        const result = await pool.query("SELECT id, name, price, in_stock FROM products WHERE id = $1", [id]);
        return result.rows[0]!;
    }

    async create(input: NewProduct) {
        const { name, price } = input;
        await pool.query("INSERT INTO products (name, price) VALUES ($1, $2)", [name, price]);
    }

    async remove(id: number): Promise<void> {
        await pool.query("DELETE FROM products WHERE id = $1", [id]);
    }
}

export default new ProductService();
