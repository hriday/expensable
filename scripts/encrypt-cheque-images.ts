// One-time migration (H4): encrypt existing void-cheque images at rest. Walks the banking
// volume, and for each file: if it already carries the "ENCv1" magic prefix it's skipped;
// otherwise it's read, encrypted with APP_ENCRYPTION_KEY, and written back in place.
//
// Idempotent via the magic-prefix check — re-running only touches still-plaintext files. The
// serve route and the migration both treat a prefix-less blob as legacy plaintext, so images
// keep serving before, during, and after this runs.
//
// This script is NOT wired into app boot or CI — run it explicitly:
//   APP_ENCRYPTION_KEY=... BANKING_DIR=/data/banking npx tsx scripts/encrypt-cheque-images.ts
//
// Order (see deploy notes): deploy the decrypt-on-read code first (it serves legacy plaintext
// unchanged), then run this. Rollback: prefix-less files are untouched; to undo an encrypted
// file, restore it from the pre-migration volume snapshot. Take a volume snapshot before running.
import fs from "node:fs";
import path from "node:path";
import { bankingDir } from "../src/lib/banking";
import { encryptBlob, isEncryptedBlob } from "../src/lib/crypto";

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function main() {
  const dir = bankingDir();
  if (!fs.existsSync(dir)) {
    console.log(`[encrypt-cheque-images] banking dir ${dir} does not exist — nothing to do`);
    return;
  }
  const files = walk(dir);
  console.log(`[encrypt-cheque-images] ${files.length} file(s) under ${dir}`);

  let encrypted = 0;
  let alreadyEncrypted = 0;
  for (const file of files) {
    const buf = fs.readFileSync(file);
    if (isEncryptedBlob(buf)) {
      alreadyEncrypted += 1;
      continue;
    }
    fs.writeFileSync(file, encryptBlob(buf));
    encrypted += 1;
  }

  console.log(
    `[encrypt-cheque-images] done — encrypted ${encrypted} file(s), skipped ${alreadyEncrypted} already-encrypted`
  );
}

try {
  main();
} catch (err) {
  console.error("[encrypt-cheque-images] FAILED:", err);
  process.exitCode = 1;
}
