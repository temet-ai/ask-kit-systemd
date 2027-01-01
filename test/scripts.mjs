// Offline: the scripts run against files made here. node test/scripts.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { make } from "../host.mjs";
import disk from "../scripts/disk.mjs";
import logfiles, { toMs } from "../scripts/logfiles.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "systemd-kit-"));
try {
  assert.equal(toMs("2026-11-18T00:06Z", "+02:00"), Date.parse("2026-11-18T00:06:00Z"));
  assert.equal(toMs("2026-11-18 02:06", "+02:00"), Date.parse("2026-11-18T00:06:00Z"));
  assert.equal(toMs("-3h", "+02:00", 36e5 * 5), 36e5 * 2);
  assert.ok(Number.isNaN(toMs("last tuesday", "+02:00")));

  const host = make({ settings: {} });
  const esc = "\x1b[";
  const app = path.join(dir, "post office.log");
  fs.writeFileSync(app, [
    `${esc}2m2026-11-18T00:05:59.1Z${esc}0m INFO early ${esc}3mjob${esc}0m${esc}2m=${esc}0m11`,
    `${esc}2m2026-11-18T00:06:41.0Z${esc}0m INFO start failed=0 ${esc}3mjob${esc}0m${esc}2m=${esc}0m11`,
    `${esc}2m2026-11-18T00:30:00.0Z${esc}0m INFO other ${esc}3mjob${esc}0m${esc}2m=${esc}0m12`,
    `${esc}2m2026-11-18T01:26:32.0Z${esc}0m INFO the change was refused token=octarine ${esc}3mjob${esc}0m${esc}2m=${esc}0m11`,
    `${esc}2m2026-11-18T01:30:01.0Z${esc}0m INFO late ${esc}3mjob${esc}0m${esc}2m=${esc}0m11`,
  ].join("\n") + "\n");
  const later = path.join(dir, "later.log");
  fs.writeFileSync(later, "2026-12-01T00:00:00Z INFO job=11\n");
  const plain = path.join(dir, "plain.log");
  fs.writeFileSync(plain, "job=11 without a time\n");
  const w = { since: "2026-11-18T00:06Z", until: "2026-11-18T01:30Z" };
  const r = await logfiles({ host }, { path: [app, later, plain, path.join(dir, "gone.log")], grep: "job=11", ...w });
  const [a, p, g] = r.files;
  assert.equal(a.total, 2);
  assert.match(a.tail[0], /^2026-11-18T00:06:41\.0Z INFO start failed=0 job=11$/);
  assert.equal(a.errorLines.length, 1);
  assert.doesNotMatch(JSON.stringify(r), /octarine/);
  assert.equal(a.first, "2026-11-18T00:05:59.000Z");
  assert.deepEqual(r.startAfter, [later]);
  assert.match(p.note, /no line here starts with/);
  assert.match(g.note, /cannot be read/);

  // The newest lines are the ones kept, and the count covers all of them.
  const busy = path.join(dir, "busy.log");
  fs.writeFileSync(busy, Array.from({ length: 5000 }, (_, i) => `2026-11-18T01:00:00Z ${"abcdefghij"[i % 10]} clacks ${i}`).join("\n") + "\n");
  const b = (await logfiles({ host }, { path: busy, grep: "^2026.*clacks", lines: 3, ...w })).files[0];
  assert.equal(b.total, 5000);
  assert.match(b.tail.at(-1), /clacks 4999/);

  for (const d of ["mike/target", "mike/target/target", "mike/wt/target", "ui/node_modules"]) {
    fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, d, "f"), Buffer.alloc(300_000, 1));
  }
  const d = await disk({ host }, { path: dir, named: ["target", "node_modules"] });
  assert.equal(d.named.count, 3);
  assert.ok(d.named.folders[0].path.endsWith("mike/target"));
  assert.equal((await disk({ host }, { path: dir })).named, undefined);
  console.log("ok");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
