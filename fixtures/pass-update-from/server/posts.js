const pool = require("./db");
async function bump(id) {
    await pool.query("UPDATE posts SET views = views + 1 FROM users u WHERE posts.user_id = u.id AND posts.id = $1", [id]);
    await pool.query("UPDATE posts p SET hidden = true FROM users u WHERE p.user_id = u.id AND u.banned = true");
}
module.exports = { bump };
