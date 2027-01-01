import { lines } from "../lib.mjs";

export const meta = {
  purpose:
    "What uses the disk: mounted filesystems with size, used and free (pseudo filesystems left out), and the biggest folders and files directly under a path (default the home folder). Stays on one filesystem. To go deeper, run it again on the biggest folder. Also what Docker holds and could free (docker system df), and, with `named`, the size of every folder of those names below the path: build output and dependencies in each worktree.",
  params: { path: "folder to size; default home. '/' can take minutes on a big disk", depth: "folder levels to size, default 1", top: "how many entries, default 15", named: "folder names to find at any depth and size, in an array, e.g. ['target', 'node_modules', '.venv']; give the projects folder as `path`", machine: "default this machine", timeout: "seconds allowed for du, default 100" },
  returns: "{machine, filesystems:[{mount, size, used, avail, usePct, device}], path, biggest:[{size, bytes, path}], docker?:[{type, size, reclaimable, total, active}], named?:{total, count, folders:[{size, bytes, path}], note?}, note?}",
  example: 'await scripts.run("disk", { path: "~/.cache" })',
};

const human = (b) => (b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(1)}G` : b >= 2 ** 20 ? `${(b / 2 ** 20).toFixed(0)}M` : `${Math.round(b / 1024)}K`);
const PSEUDO = /^(tmpfs|devtmpfs|dev|run|efivarfs|overlay|squashfs|proc|sysfs|cgroup2?|none)$|^\/dev\/loop/;

export default async function ({ host }, { path = "~", depth = 1, top = 15, named, machine, timeout = 100 }) {
  const name = host.resolve(machine);
  const info = await host.info(name);
  if (!info.reachable) return { machine: name, reachable: false, error: info.error };
  const mac = info.os === "darwin";
  // df is instant and du can take a while: start both now.
  const duP = mac ? host.runFor(name, timeout, "du", "-x", "-k", "-d", String(depth), path) : host.runFor(name, timeout, "du", "-x", "-B1", `--max-depth=${depth}`, path);
  const dockerP = host.runFor(name, 60, "docker", "system", "df", "--format", "{{.Type}}|{{.Size}}|{{.Reclaimable}}|{{.TotalCount}}|{{.Active}}");
  // -prune: a target inside a target is already counted in the outer one.
  const names = [named ?? []].flat().map(String);
  const namedP = names.length
    ? host.runFor(name, timeout, "find", path, "-xdev", "-type", "d", "(", ...names.flatMap((x, i) => [...(i ? ["-o"] : []), "-name", x]), ")", "-prune", "-exec", "du", "-x", "-s", "-k", "{}", "+")
    : null;
  const df = await host.run(name, "df", mac ? "-kP" : "-kP", ...(mac ? [] : []));
  const filesystems = [];
  for (const l of lines(df.out).slice(1)) {
    const c = l.trim().split(/\s+/);
    if (c.length < 6 || PSEUDO.test(c[0]) || /^\/(sys|proc|run|dev)(\/|$)/.test(c[5])) continue;
    filesystems.push({ mount: c.slice(5).join(" "), size: human(Number(c[1]) * 1024), used: human(Number(c[2]) * 1024), avail: human(Number(c[3]) * 1024), usePct: c[4], device: c[0] });
  }
  // Bind mounts and subvolumes of one device repeat its size: keep the first mount, name the others.
  const seen = new Map();
  for (const f of filesystems.slice()) {
    const k = `${f.device}|${f.size}|${f.used}`;
    if (seen.has(k)) {
      (seen.get(k).alsoMounted ??= []).push(f.mount);
      filesystems.splice(filesystems.indexOf(f), 1);
    } else seen.set(k, f);
  }
  const [du, docker, nd] = await Promise.all([duP, dockerP, namedP]);
  const sized = (r, mult) =>
    lines(r.out)
      .map((l) => l.match(/^(\d+)\s+(.*)$/))
      .filter(Boolean)
      .map((m) => ({ size: human(Number(m[1]) * mult), bytes: Number(m[1]) * mult, path: m[2] }))
      .sort((a, b) => b.bytes - a.bytes);
  const biggest = sized(du, mac ? 1024 : 1).slice(0, top + 1);
  const out = { machine: name, filesystems, path, biggest };
  if (docker.code === 0) out.docker = lines(docker.out).map((l) => l.split("|")).map(([type, size, reclaimable, total, active]) => ({ type, size, reclaimable, total: Number(total), active: Number(active) }));
  else if (docker.code !== 127) out.dockerNote = docker.err.trim().slice(0, 200);
  if (nd) {
    const all = sized(nd, 1024);
    out.named = { total: human(all.reduce((s, r) => s + r.bytes, 0)), count: all.length, folders: all.slice(0, Math.max(top, 30)) };
    if (nd.timedOut) out.named.note = `the search did not finish in ${timeout}s; the list is partial. Raise timeout or give a deeper path.`;
  }
  if (du.timedOut) out.note = `du did not finish in ${timeout}s; the sizes are partial. Try a deeper path.`;
  else if (!biggest.length) out.note = (du.err || "du printed nothing").trim().slice(0, 300);
  return out;
}
