// Loads .env before any other module reads process.env. Imported first by server.ts.
import fs from "fs";
import path from "path";

const envPath = path.join(process.cwd(), ".env");

if (fs.existsSync(envPath)) {
  for (const raw of fs.readFileSync(envPath, "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const end = value.indexOf(value[0], 1);
      value = end === -1 ? value.slice(1) : value.slice(1, end);
    } else {
      // Strip trailing inline comments: KEY=value   # comment
      value = value.replace(/\s+#.*$/, "");
    }
    // Real environment variables win over .env
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}
