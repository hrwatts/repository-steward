import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import Database from "better-sqlite3";

export function seal(data: Buffer, key: Buffer, context: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(gzipSync(data)), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]);
}

export function unseal(data: Buffer, key: Buffer, context: string): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(data.subarray(12, 28));
  return gunzipSync(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]));
}

// Only encrypted blocks and an authenticated index ever enter the private checkout.
// Unchanged blocks retain their ciphertext so a reconciliation can be a no-op.
export class StateVault {
  private hashes: string[] = [];
  constructor(private root: string, private db: string, private key: Buffer) {
    if (key.length !== 32) throw new Error("Missing or invalid state key");
  }

  private git(...args: string[]) {
    return execFileSync("git", ["-C", this.root, ...args], { encoding: "utf8" }).trim();
  }

  restore() {
    const index = join(this.root, "blocks/index.enc");
    if (!existsSync(index)) {
      if (!existsSync(join(this.root, "INITIALIZE")) || existsSync(join(this.root, "blocks")))
        throw new Error("Missing state. Refusing to reset digest history.");
      return;
    }
    const manifest = JSON.parse(unseal(readFileSync(index), this.key, "index-v1").toString());
    if (!Array.isArray(manifest) || !manifest.length) throw new Error("Invalid state index");
    this.hashes = manifest;
    const chunks = this.hashes.map((hash, i) => {
      const block = unseal(readFileSync(join(this.root, "blocks", i + ".enc")), this.key, i + ":" + hash);
      if (createHash("sha256").update(block).digest("hex") !== hash) throw new Error("Invalid state block");
      return block;
    });
    writeFileSync(this.db, Buffer.concat(chunks), { flag: "wx", mode: 0o600 });
  }

  // Run only immediately after restoring a remotely committed snapshot. The
  // referenced Git revision retains the complete plan and original responses.
  archiveCompleted(cutoff: string) {
    if (!this.hashes.length) return;
    const revision = this.git("rev-parse", "HEAD");
    const db = new Database(this.db, { fileMustExist: true });
    try {
      const eligible = db.prepare(`SELECT p.publication_key, p.payload_json FROM digest_plans p
        JOIN digest_publications d ON d.publication_key=p.publication_key
        WHERE d.logical_date < ? AND d.state IN ('merged','declined','no_change','superseded')`)
        .all<{publication_key:string;payload_json:string}>(cutoff);
      if (!eligible.length) return;
      db.exec("BEGIN IMMEDIATE");
      db.exec("CREATE TEMP TABLE archived_sources (hash TEXT PRIMARY KEY)");
      for (const row of eligible) {
        db.prepare("INSERT OR IGNORE INTO archived_sources SELECT value FROM json_each(?, '$.source_snapshot_sha256')").run(row.payload_json);
        const ids = JSON.parse(row.payload_json).decisions
          .filter((d: {accepted:boolean}) => d.accepted)
          .map((d: {item:{stable_id:string;metadata_sha256:string}}) => [d.item.stable_id,d.item.metadata_sha256]);
        db.prepare("INSERT INTO digest_archive VALUES (?, ?, ?)").run(row.publication_key,revision,JSON.stringify(ids));
        db.prepare("DELETE FROM digest_plans WHERE publication_key=?").run(row.publication_key);
      }
      db.exec(`DELETE FROM digest_source_snapshots WHERE response_sha256 IN (SELECT hash FROM archived_sources)
        AND response_sha256 NOT IN (
          SELECT value FROM digest_plans p, json_each(p.payload_json, '$.source_snapshot_sha256')
        )`);
      db.exec("COMMIT");
    } finally { db.close(); }
  }

  async checkpoint() {
    const database = new Database(this.db, { fileMustExist: true });
    let snapshot: Buffer;
    try {
      snapshot = database.serialize();
    } finally { database.close(); }
    if (!snapshot.length) throw new Error("Refusing empty state");
    const dir = join(this.root, "blocks");
    mkdirSync(dir, { recursive: true });
    const hashes: string[] = [];
    const size = 1024 * 1024;
    for (let start = 0; start < snapshot.length; start += size) {
      const block = snapshot.subarray(start, start + size);
      const hash = createHash("sha256").update(block).digest("hex");
      const i = hashes.length;
      hashes.push(hash);
      if (this.hashes[i] !== hash) writeFileSync(join(dir, i + ".enc"), seal(block, this.key, i + ":" + hash));
    }
    if (JSON.stringify(hashes) !== JSON.stringify(this.hashes)) {
      for (let i = hashes.length; i < this.hashes.length; i++) unlinkSync(join(dir, i + ".enc"));
      writeFileSync(join(dir, "index.enc"), seal(Buffer.from(JSON.stringify(hashes)), this.key, "index-v1"));
      const marker = join(this.root, "INITIALIZE");
      if (existsSync(marker)) unlinkSync(marker);
      this.git("add", "--all", "--", "blocks");
      this.git("add", "-u");
      if (this.git("diff", "--cached", "--name-only")) {
        this.git("-c", "user.name=Repository Steward", "-c", "user.email=repository-steward[bot]@users.noreply.github.com",
          "commit", "-m", "Checkpoint encrypted digest evidence");
      }
      this.git("push", "origin", "HEAD:main");
      this.hashes = hashes;
    }
  }
}
