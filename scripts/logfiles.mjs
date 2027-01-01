import { ERR_LINE, collapse, lines, unitNames } from "../lib.mjs";

export const meta = {
  purpose:
    "What a service's own log files say: finds the files its processes write to (the journal often has only its start and stop lines), or takes `path`, and returns the lines in a time window that match a regex, colour codes removed. Use it when `logs` shows little, and for 'what do the X logs say about Y between T1 and T2'. Rotated files beside the open ones are read too.",
  params: {
    unit: "unit name or fragment ('my-app'); its open *.log files are searched",
    path: "instead of unit: a log file, or several in an array",
    grep: "extended regex a line must match, case ignored, matched after colour codes are removed ('job=11|shutting down')",
    since: "start of the window: '-1h' (default), '-3d', or a date and time; give the zone ('2026-11-18T00:06Z'), without one it is the machine's local time",
    until: "end of the window, same forms; default now",
    machine: "default this machine",
    scope: "'user' or 'system'; default both",
    lines: "newest matching lines to return per file, default 40",
  },
  returns:
    "{machine, units, since, until (UTC), files:[{path, first (time of its first line, UTC), total, errorLines:[line], tail:[line], note?}], startAfter:[path] (files that begin after the window), skipped:[path], note?}. total counts every matching line in the window; a `first` later than `since` means older lines are gone.",
  example: 'await scripts.run("logfiles", { unit: "my-app", grep: "job=11", since: "2026-11-18T00:06Z", until: "2026-11-18T01:30Z" })',
};

const UNIT_MS = { s: 1e3, m: 6e4, min: 6e4, h: 36e5, d: 864e5, w: 6048e5 };
const STAMP = /(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d(?::\d\d)?)(?:[.,]\d+)?\s?(Z|UTC|[+-]\d\d:?\d\d)?/;
const MAX_FILES = 20;
const NO_ERRORS = /\b(fail(ed|ures?)?|errors?)"?[=:]\s*0\b/gi; // a count of none: failed=0

/** A time as typed, or the first timestamp in a log line, in ms; `zone` ("+02:00") applies when none is written. */
export function toMs(text, zone, now = Date.now()) {
  const s = String(text).trim();
  if (s === "now") return now;
  const rel = s.match(/^-(\d+)\s*(s|min|m|h|d|w)$/);
  if (rel) return now - Number(rel[1]) * UNIT_MS[rel[2]];
  const offset = Number(`${zone[0]}1`) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6))) * 6e4;
  const day = new Date(now + offset).toISOString().slice(0, 10);
  if (s === "today") return Date.parse(`${day}T00:00:00${zone}`);
  if (s === "yesterday") return Date.parse(`${day}T00:00:00${zone}`) - 864e5;
  const m = (/^\d{4}-\d\d-\d\d$/.test(s) ? `${s} 00:00` : s).match(STAMP);
  if (!m) return NaN;
  const z = !m[3] ? zone : m[3] === "UTC" ? "Z" : m[3].replace(/^([+-]\d\d)(\d\d)$/, "$1:$2");
  return Date.parse(`${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}${z}`);
}

// Runs on the machine, one file after another, so only the answer travels. The first awk drops colour codes and
// keeps lines stamped inside the window: a stamp in UTC against the UTC bounds, any other against the local ones.
// The last one counts and keeps the newest lines and the newest that look like errors.
const SCAN = String.raw`export LC_ALL=C; ulo=$1; uhi=$2; llo=$3; lhi=$4; pat=$5; n=$6; shift 6
for f in "$@"; do
  printf 'FILE %s\n' "$f"
  [ -r "$f" ] || { echo "NOTE cannot be read"; continue; }
  case "$f" in *.gz) r="gzip -dc";; *) r=cat;; esac
  $r -- "$f" | awk -v ulo="$ulo" -v uhi="$uhi" -v llo="$llo" -v lhi="$lhi" '
    { gsub(/\033\[[0-9;]*m/, "") }
    match($0, /[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9][T ][0-9][0-9]:[0-9][0-9](:[0-9][0-9])?/) && RSTART < 40 {
      d = substr($0, RSTART, RLENGTH); sub(/ /, "T", d); z = substr($0, RSTART + RLENGTH, 18)
      utc = z ~ /^([.,][0-9]+)? ?(Z|UTC|[+]00:?00)/
      if (!seen++) print "FIRST " substr($0, 1, 120)
      if (utc ? (d >= ulo && d <= uhi) : (d >= llo && d <= lhi)) print "L " $0
    }' | { IFS= read -r first && printf '%s\n' "$first"; grep -aiE -- "$pat"; } | awk -v n="$n" '
    /^FIRST / { print; next }
    { l = substr($0, 1, 600); keep[t++ % n] = l }
    tolower($0) ~ /error|fail|fatal|panic|critical|denied|timed? ?out|killed|segfault|core dumped|oom|out of memory|exception|traceback|refused|abort|crash/ { bad[e++ % 60] = l }
    END { print "TOTAL " t + 0
      for (i = (e > 60 ? e - 60 : 0); i < e; i++) print "E" substr(bad[i % 60], 2)
      for (i = (t > n ? t - n : 0); i < t; i++) print keep[i % n] }'
done`;

export default async function ({ host }, { unit, path, grep = "", since = "-1h", until = "now", machine, scope, lines: n = 40 }) {
  if (!unit && !path) throw new Error("logfiles needs `unit` or `path`");
  const name = host.resolve(machine);
  const info = await host.info(name);
  if (!info.reachable) return { machine: name, reachable: false, error: info.error };

  const tz = (await host.run(name, "date", "+%z")).out.trim().replace(/^([+-]\d\d)(\d\d)$/, "$1:$2") || "+00:00";
  const from = toMs(since, tz);
  const to = toMs(until, tz);
  if (Number.isNaN(from) || Number.isNaN(to)) throw new Error(`logfiles cannot read the time ${Number.isNaN(from) ? since : until}; use '-3h' or '2026-11-18T00:06Z'`);

  let paths = path ? [path].flat() : [];
  let units = [];
  // The same name can exist in both scopes: name it once.
  const unitList = () => [...new Set(units.map((u) => u.unit))];
  if (!paths.length) {
    if (!info.systemd) return { machine: name, os: info.os, systemd: false, note: "no systemd here to find the unit's files from; pass `path`" };
    const perScope = await Promise.all((await host.scopes(name, scope)).map(async (sc) => {
      const names = (await unitNames(host, name, sc, unit)).filter((u) => u.endsWith(".service")).slice(0, 6);
      const groups = await Promise.all(names.map((u) => host.run(name, "systemctl", sc, "show", u, "-p", "ControlGroup")));
      return names.map((u, i) => ({ unit: u, group: groups[i].out.trim().replace(/^ControlGroup=/, "") }));
    }));
    units = perScope.flat();
    const groups = units.map((u) => u.group).filter(Boolean);
    if (groups.length) {
      const r = await host.run(name, "sh", "-c", 'for g in "$@"; do for p in $(find "/sys/fs/cgroup$g" -name cgroup.procs -exec cat {} + 2>/dev/null); do find "/proc/$p/fd" -lname "/*.log" -printf "%l\\n" 2>/dev/null; done; done | sort -u', "sh", ...groups);
      paths = lines(r.out);
    }
    if (!paths.length) return { machine: name, units: unitList(), files: [], note: units.length ? "no running process of these units has a *.log file open (or it belongs to another user); use `logs` for the journal, or pass `path`" : `no service matches *${unit}*` };
    // Rotated neighbours: app.log.1, app.log.2.gz, app.2026-11-18.log. Only those written to since the window opened.
    const near = await Promise.all(paths.map((p) => {
      const dir = p.slice(0, p.lastIndexOf("/")) || "/";
      const stem = p.slice(p.lastIndexOf("/") + 1).replace(/[.-]?\d{4}-?\d\d-?\d\d.*$|\.log$/, "");
      return host.run(name, "find", dir, "-maxdepth", "1", "-type", "f", "-name", `${stem.replace(/[[\]*?\\]/g, "\\$&")}[.-]*`, "-newermt", `@${Math.floor(from / 1000)}`);
    }));
    paths = [...new Set([...paths, ...near.flatMap((r) => lines(r.out)).filter((p) => /\.log/.test(p))])];
  }

  const utc = (ms) => new Date(ms).toISOString().slice(0, 19);
  const shift = toMs("2000-01-01 00:00", "+00:00") - toMs("2000-01-01 00:00", tz);
  const read = paths.slice(0, MAX_FILES);
  const keep = Math.max(1, Math.min(Number(n) || 40, 400));
  // The pattern sees "L " in front of each line: let ^ mean the start of the line itself.
  const pattern = grep ? String(grep).replace(/(^|[|(])\^/g, "$1^L ") : ".";
  const r = await host.run(name, "sh", "-c", SCAN, "sh", utc(from), utc(to), utc(from + shift), utc(to + shift), pattern, String(keep), ...read);
  const files = [];
  const startAfter = [];
  for (const block of r.out.split(/^FILE /m).slice(1)) {
    const [p, ...rows] = block.split("\n").filter(Boolean);
    const field = (tag) => rows.filter((l) => l.startsWith(`${tag} `)).map((l) => l.slice(tag.length + 1));
    const firstLine = field("FIRST")[0];
    const first = firstLine ? toMs(firstLine, tz) : NaN;
    if (first > to) {
      startAfter.push(p);
      continue;
    }
    const errors = field("E").map(host.redact).filter((l) => ERR_LINE.test(l.replace(NO_ERRORS, "")));
    const row = { path: p, first: firstLine ? new Date(first).toISOString() : undefined, total: Number(field("TOTAL")[0] ?? 0), errorLines: collapse(errors, 400).slice(-15), tail: collapse(field("L").map(host.redact), 400) };
    const note = field("NOTE")[0] ?? (firstLine ? undefined : "no line here starts with a date and time, so the window cannot be applied; read it with host.run");
    files.push(note ? { ...row, note } : row);
  }
  const note = r.timedOut ? "the scan ran out of time, so files are missing or partial; narrow it with `path`" : r.err.trim().slice(0, 300) || undefined;
  return { machine: name, units: unitList(), since: new Date(from).toISOString(), until: new Date(to).toISOString(), files, startAfter, skipped: paths.slice(MAX_FILES), ...(note ? { note } : {}) };
}
