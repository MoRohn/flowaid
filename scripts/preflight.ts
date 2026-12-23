/**
 * Preflight checks shared by `pnpm preflight` and `pnpm start`. They run on plain Node (native
 * type stripping) before dependencies are installed, so this file imports only `node:`
 * built-ins and uses only erasable TypeScript syntax.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import { choosePort, portIsFree, type PortChoice } from "./ports.ts";

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export function readEnvFile(path: string): Record<string, string> {
  return existsSync(path) ? (parseEnv(readFileSync(path, "utf8")) as Record<string, string>) : {};
}

export function localEnvironment() {
  return { ...readEnvFile(join(ROOT, ".env")), ...readEnvFile(join(ROOT, ".env.local")) };
}

/** Leave ports owned by intermittent services or public tunnels alone, even between restarts. */
export function reservedPorts(env: Record<string, string>): number[] {
  const value = env.FLOWAID_RESERVED_PORTS;
  if (!value?.trim()) return [];
  const ports = value.split(",").map(Number);
  if (ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535))
    throw new Error(
      "FLOWAID_RESERVED_PORTS must be a comma-separated list of ports from 1 to 65535.",
    );
  return ports;
}

/** The interface `pnpm start` binds unless told otherwise: this computer only. */
export const DEFAULT_HOST = "127.0.0.1";
/** The name the local app is opened at: *.localhost always reaches this computer (RFC 6761). */
export const DEFAULT_DOMAIN = "flowaid.localhost";
/** Where the UI playground listens unless told otherwise (packages/ui/playground/vite.config.ts). */
export const DEFAULT_PORT = 5178;

/** 127.x, ::1 and localhost: a bind address only this computer can connect to. */
export function isLoopbackBind(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}

/**
 * The auth mode `pnpm start` runs with on this bind address. Local mode (no sign-in) is only
 * safe while nothing but this computer can connect: bound to another interface it is forced to
 * `password`, and asking for `local` explicitly is refused.
 */
export function authModeForBind(
  host: string,
  requested: string | undefined,
): { mode: string | undefined; forced: boolean } | { error: string } {
  if (isLoopbackBind(host)) return { mode: requested, forced: false };
  if (requested === "local")
    return {
      error: `FLOWAID_AUTH_MODE=local opens the app without signing in, so it only runs bound to this computer; --host ${host} exposes it to your network. Drop FLOWAID_AUTH_MODE (or set it to password), or bind to 127.0.0.1.`,
    };
  return { mode: "password", forced: requested !== "password" };
}

/** `info` never blocks; `warn` is fixable later or automatically; `fail` stops `pnpm start`. */
export type CheckStatus = "ok" | "info" | "warn" | "fail";

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
}

export type Version = readonly [major: number, minor: number, patch: number];

export function parseVersion(text: string): Version | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/** The lower bound of an `engines` range such as `>=24.0.0` or `^24.1`; null when there is none. */
export function minimumFromRange(range: string): Version | null {
  const m = /(?:>=|\^|~)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(range);
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

const formatVersion = (v: Version) => v.join(".");

export interface RootManifest {
  engines?: { node?: string };
  packageManager?: string;
}

export function readManifest(root: string = ROOT): RootManifest {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as RootManifest;
}

export function checkNode(current: string, range: string | undefined): CheckResult {
  const name = "Node.js";
  const found = parseVersion(current);
  const min = range ? minimumFromRange(range) : null;
  if (!found) return { name, status: "fail", detail: `unrecognised version ${current}` };
  if (min && compareVersions(found, min) < 0) {
    return {
      name,
      status: "fail",
      detail: `v${formatVersion(found)} is older than the required ${range}`,
      fix: `install Node.js ${min[0]} or newer (the repository pins it in .nvmrc: nvm install)`,
    };
  }
  return {
    name,
    status: "ok",
    detail: `v${formatVersion(found)}${range ? ` (requires ${range})` : ""}`,
  };
}

/** `found` is the output of `pnpm --version`, or null when pnpm is not on the PATH. */
export function checkPnpm(found: string | null, packageManager: string | undefined): CheckResult {
  const name = "pnpm";
  const expectedText = packageManager?.startsWith("pnpm@") ? packageManager.slice(5) : undefined;
  const expected = expectedText ? parseVersion(expectedText) : null;
  const install = expectedText
    ? `corepack enable && corepack prepare pnpm@${expectedText} --activate`
    : "corepack enable";
  if (found === null) {
    return { name, status: "fail", detail: "not found on PATH", fix: install };
  }
  const version = parseVersion(found);
  if (!version)
    return { name, status: "fail", detail: `unrecognised version ${found}`, fix: install };
  if (!expected) return { name, status: "ok", detail: formatVersion(version) };
  if (version[0] !== expected[0]) {
    return {
      name,
      status: "fail",
      detail: `${formatVersion(version)}, but the repository uses pnpm ${formatVersion(expected)}`,
      fix: install,
    };
  }
  if (compareVersions(version, expected) !== 0) {
    return {
      name,
      status: "warn",
      detail: `${formatVersion(version)} (the repository pins ${formatVersion(expected)})`,
      fix: install,
    };
  }
  return { name, status: "ok", detail: formatVersion(version) };
}

function mtime(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Installed dependencies are current when pnpm's install snapshot (`node_modules/.pnpm/lock.yaml`)
 * is at least as new as `pnpm-lock.yaml`; a pull that changes the lockfile makes it stale.
 */
export function checkDependencies(root: string = ROOT): CheckResult {
  const name = "Dependencies";
  const installed = mtime(join(root, "node_modules/.pnpm/lock.yaml"));
  const lockfile = mtime(join(root, "pnpm-lock.yaml"));
  if (installed === null) {
    return { name, status: "warn", detail: "not installed", fix: "pnpm install" };
  }
  if (lockfile !== null && lockfile > installed) {
    return {
      name,
      status: "warn",
      detail: "out of date with pnpm-lock.yaml",
      fix: "pnpm install",
    };
  }
  return { name, status: "ok", detail: "installed and in sync with pnpm-lock.yaml" };
}

export { portIsFree };

/** Another app can return 200 for any path. Check the API contract directly and via Next. */
export async function isReadyResponse(path: string, res: Response): Promise<boolean> {
  if (!res.ok || path === "/login") {
    await res.body?.cancel();
    return res.ok;
  }
  try {
    const body = (await res.json()) as {
      status?: string;
      checks?: { database?: string };
      ready?: boolean;
    };
    if (path === "/readyz") return body.ready === true;
    return path === "/v1/ready" && body.status === "ready" && body.checks?.database === "ok";
  } catch {
    return false;
  }
}

export interface PortCheckOptions {
  /** Row name in the report. */
  name?: string;
  /** The flag that sets this port, for the fix line. */
  flag?: string;
  /** Passed by the user: a busy port fails instead of falling back to the next free one. */
  explicit?: boolean;
  reserved?: readonly number[];
  /** Ports a fallback must skip. */
  avoid?: readonly number[];
}

/** The report row for a port choice (see choosePort in ports.ts). */
export function portCheckResult(
  host: string,
  choice: PortChoice,
  { name = "Web port", flag = "--port", reserved }: PortCheckOptions = {},
): CheckResult {
  if (reserved?.includes(choice.requested) && (choice.ok || choice.reason === "in-use")) {
    const detail = `${host}:${choice.requested} is reserved by FLOWAID_RESERVED_PORTS`;
    if (choice.ok)
      return { name, status: "info", detail: `${detail}; using ${choice.port} instead` };
    return { name, status: "fail", detail, fix: `pass another ${flag} or omit it` };
  }
  if (choice.ok && !choice.fallback)
    return { name, status: "ok", detail: `${host}:${choice.port} is free` };
  if (choice.ok)
    return {
      name,
      status: "info",
      detail: `${host}:${choice.requested} is in use (another app); using ${choice.port} instead`,
    };
  return {
    name,
    status: "fail",
    detail:
      choice.reason === "in-use"
        ? `${host}:${choice.requested} is already in use`
        : `${host}:${choice.requested} and the ports after it are in use`,
    fix: `stop the app using it, or pass another ${flag}`,
  };
}

/** Whether host:port can be listened on; a busy default falls back to the next free port. */
export async function checkPort(
  host: string,
  port: number,
  options: PortCheckOptions = {},
): Promise<CheckResult & { port: number }> {
  const choice = await choosePort(
    { port, explicit: options.explicit ?? true, avoid: options.avoid, reserved: options.reserved },
    (p) => portIsFree(host, p),
  );
  return { ...portCheckResult(host, choice, options), port: choice.ok ? choice.port : port };
}

/** Runs a command and returns its trimmed stdout, or null when it is missing or fails. */
export function probe(command: string, args: readonly string[]): string | null {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf8",
    shell: process.platform === "win32",
    timeout: 15_000,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** Docker is optional today: only the application stack (not built yet) needs it. */
export function checkDocker(compose: string | null, daemonUp: boolean): CheckResult {
  const name = "Docker";
  if (compose === null) {
    return {
      name,
      status: "info",
      detail: "not found; optional until the API, worker and web apps ship (docker compose)",
    };
  }
  return {
    name,
    status: "info",
    detail: daemonUp
      ? `${compose}; daemon running`
      : `${compose}; daemon not running (optional for now)`,
  };
}

export interface PreflightOptions {
  /** Port rows already checked (checkPort), listed after the dependencies. */
  ports?: readonly CheckResult[];
}

export function runPreflight(options: PreflightOptions = {}): CheckResult[] {
  const manifest = readManifest();
  const results: CheckResult[] = [
    checkNode(process.versions.node, manifest.engines?.node),
    checkPnpm(probe("pnpm", ["--version"]), manifest.packageManager),
    checkDependencies(),
  ];
  results.push(...(options.ports ?? []));
  if (!existsSync(join(ROOT, ".git"))) {
    results.push({ name: "Git", status: "info", detail: "not a git checkout" });
  }
  const compose = probe("docker", ["compose", "version", "--short"]);
  results.push(
    checkDocker(
      compose === null ? null : `Compose ${compose}`,
      compose !== null && probe("docker", ["info", "--format", "{{.ServerVersion}}"]) !== null,
    ),
  );
  return results;
}

export const hasFailures = (results: readonly CheckResult[]) =>
  results.some((r) => r.status === "fail");

const SYMBOL: Record<CheckStatus, string> = { ok: "✓", info: "·", warn: "!", fail: "✗" };
const COLOR: Record<CheckStatus, number> = { ok: 32, info: 90, warn: 33, fail: 31 };

/** A padded, optionally coloured report: one line per check, with the fix under it. */
export function formatReport(results: readonly CheckResult[], color = false): string {
  const paint = (status: CheckStatus, text: string) =>
    color ? `\u001b[${COLOR[status]}m${text}\u001b[0m` : text;
  const width = Math.max(...results.map((r) => r.name.length));
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`  ${paint(r.status, SYMBOL[r.status])} ${r.name.padEnd(width)}  ${r.detail}`);
    if (r.fix && r.status !== "ok") {
      lines.push(`    ${" ".repeat(width)}  ${paint(r.status, "→")} ${r.fix}`);
    }
  }
  return lines.join("\n");
}

/** True when stdout is a terminal that accepts colour (honours NO_COLOR and FORCE_COLOR). */
export const useColor = (): boolean =>
  Boolean(process.stdout.isTTY && process.stdout.hasColors?.());
