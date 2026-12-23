require("dotenv").config();              // your .env
require("dotenv").config({ path: ".env.local" }); // Neon DB URL (won't override .env)
const { neon } = require("@neondatabase/serverless");
const fs = require("fs");

const sql = neon(process.env.DATABASE_URL);
const raw = fs.readFileSync("./sql/001_schema.sql", "utf8");
// Strip full-line SQL comments so chunks that start with "--" are not dropped.
const stripped = raw
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("--"))
  .join("\n");

const statements = stripped
  .split(";")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

(async () => {
  try {
    statements.forEach((s, i) => console.log(i, ":", s.slice(0, 50).replace(/\s+/g, " ")));
    for (const stmt of statements) {
      await sql.query(stmt);
    }

    // Seed the five teams if they don't exist yet.
    for (let i = 1; i <= 5; i++) {
      await sql.query(
        `INSERT INTO teams (name, description) VALUES ($1, $2)
         ON CONFLICT (name) DO NOTHING`,
        [`Team ${i}`, `BuzzChat Labs Team ${i}`]
      );
    }

    console.log(`Applied ${statements.length} schema statements and seeded teams.`);
    process.exit(0);
  } catch (err) {
    console.error("Failed to apply schema:", err);
    process.exit(1);
  }
})();
