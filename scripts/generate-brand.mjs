import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const desktop = join(root, "apps/desktop");
const tauriBase = JSON.parse(readFileSync(join(desktop, "src-tauri/tauri.base.json"), "utf8"));
const run = promisify(execFile);

function writeGenerated(path, content) {
  const bytes = Buffer.from(content);
  if (existsSync(path) && readFileSync(path).equals(bytes)) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function readBrand(sources) {
  const { displayName, tagline, accent } = JSON.parse(readFileSync(join(sources, "brand.json"), "utf8"));
  if (typeof displayName !== "string" || !displayName.trim() || /[\u0000-\u001f\u007f/\\]/u.test(displayName)) {
    throw new Error("Brand displayName must be a nonempty name without control characters or path separators.");
  }
  if (typeof tagline !== "string" || typeof accent !== "string" || !/^#[0-9a-f]{6}$/i.test(accent)) {
    throw new Error("Brand requires a tagline and a six-digit accent color.");
  }
  return { displayName, tagline, accent };
}

export function readEdition(sources, environment = process.env) {
  const { id } = JSON.parse(readFileSync(join(sources, "edition.json"), "utf8"));
  if (id !== "noncommercial" && id !== "commercial") {
    throw new Error("Edition must be noncommercial or commercial.");
  }
  const sourceBuild = environment.RAQSH_SOURCE_BUILD === "1";
  const publicKey = sourceBuild ? "" : environment.RAQSH_LICENSE_PUBLIC_KEY?.trim() ?? "";
  const termsPath = environment.RAQSH_TRIAL_TERMS_FILE || join(sources, "TRIAL-TERMS.txt");
  const origin = sourceBuild ? "" : environment.RAQSH_LICENCE_ORIGIN?.trim() ?? "";
  const grantKeys = sourceBuild ? "" : environment.RAQSH_GRANT_PUBLIC_KEYS?.trim() ?? "";
  if (origin || grantKeys) {
    const url = new URL(origin);
    const testOrigin = environment.RAQSH_TRIAL_TERMS_FILE && url.protocol === "http:" && url.hostname === "127.0.0.1";
    if (id !== "noncommercial" || url.origin !== origin || (url.protocol !== "https:" && !testOrigin)) {
      throw new Error("Configure a canonical HTTPS licence origin for the public release.");
    }
    const keys = JSON.parse(grantKeys);
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > 3 || new Set(keys).size !== keys.length || keys.some((key) => {
      if (typeof key !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(key)) return true;
      const bytes = Buffer.from(key, "base64url");
      return bytes.length !== 32 || bytes.toString("base64url") !== key;
    })) throw new Error("Configure one to three Ed25519 grant verification keys in RAQSH_GRANT_PUBLIC_KEYS.");
    const license = readFileSync(termsPath, "utf8");
    if (!license.trim()) throw new Error("The trial terms are empty.");
    return {
      id: "managed", label: "Licence", summary: "", licenseTitle: "Raqsh trial and licence terms",
      packageLicense: "LicenseRef-Raqsh-Trial", publicUpdates: true, license, publicKey: "", trialDays: 28,
      managed: { origin, keys },
    };
  }
  if (!sourceBuild && (publicKey || environment.RAQSH_TRIAL_TERMS_FILE || existsSync(termsPath))) {
    if (!environment.RAQSH_TRIAL_TERMS_FILE) throw new Error("Public trial releases require the licence service configuration.");
    if (id !== "noncommercial") throw new Error("Trial builds use the public release configuration.");
    const key = Buffer.from(publicKey, "base64");
    if (key.length !== 42 || key.toString("base64") !== publicKey || key.subarray(0, 2).toString() !== "Ed") {
      throw new Error("Trial builds require a Minisign public key in RAQSH_LICENSE_PUBLIC_KEY.");
    }
    const license = readFileSync(termsPath, "utf8");
    if (!license.trim()) throw new Error("The trial terms are empty.");
    return {
      id: "trial", label: "Free trial", summary: "",
      licenseTitle: "Raqsh trial and licence terms", packageLicense: "LicenseRef-Raqsh-Trial",
      publicUpdates: true, license, publicKey, trialDays: 28,
    };
  }
  const commercial = id === "commercial";
  const licensePath = commercial ? join(sources, "COMMERCIAL-LICENSE.txt") : join(root, "LICENSE");
  const license = readFileSync(licensePath, "utf8");
  if (!license.trim()) throw new Error("The edition license is empty.");
  return {
    id,
    label: commercial ? "Commercial edition" : "Noncommercial edition",
    summary: commercial ? "Licensed for commercial use." : "Free for personal and other permitted noncommercial use.",
    licenseTitle: commercial ? "Raqsh Commercial License" : "PolyForm Noncommercial License 1.0.0",
    packageLicense: commercial ? "LicenseRef-Raqsh-Commercial" : "PolyForm-Noncommercial-1.0.0",
    publicUpdates: !commercial,
    license,
    publicKey: "",
    trialDays: 0,
  };
}

export async function generateBrand(sources = join(root, "branding"), output = desktop, environment = process.env) {
  const brand = readBrand(sources);
  const { id, label, summary, licenseTitle, packageLicense, publicUpdates, license, publicKey, trialDays, managed } = readEdition(sources, environment);
  const svg = readFileSync(join(sources, "icon.svg"), "utf8").replaceAll('fill="currentColor"', `fill="${brand.accent}"`);
  const tauri = structuredClone(tauriBase);
  tauri.app.windows[0].title = brand.displayName;
  tauri.bundle.license = packageLicense;
  if (!publicUpdates) tauri.plugins.updater.endpoints = [];
  const markupEscapes = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
  const plistName = brand.displayName.replace(/[&<>]/g, (character) => markupEscapes[character]);
  const desktopName = brand.displayName.replaceAll("{{", "\\{{");

  const scratch = mkdtempSync(join(tmpdir(), "raqsh-icons-"));
  try {
    const iconPath = join(scratch, "source.svg");
    const iconOutput = join(scratch, "icons");
    writeGenerated(iconPath, svg);
    await run("pnpm", ["exec", "tauri", "icon", iconPath, "--output", iconOutput], { cwd: root });
    for (const icon of tauri.bundle.icon) {
      writeGenerated(join(output, "src-tauri", icon), readFileSync(join(iconOutput, icon.slice("icons/".length))));
    }
    writeGenerated(join(output, "src-tauri/tauri.conf.json"), `${JSON.stringify(tauri, null, 2)}\n`);
    writeGenerated(join(output, "src-tauri/generated/Raqsh-LICENSE.txt"), license);
    writeGenerated(join(output, "src-tauri/generated/edition"), id);
    writeGenerated(join(output, "src-tauri/generated/license-public-key"), publicKey);
    writeGenerated(join(output, "src-tauri/generated/trial-days"), String(trialDays));
    writeGenerated(join(output, "src-tauri/generated/licence-service.json"), JSON.stringify(managed ?? null));
    writeGenerated(join(output, "src-tauri/generated/main.desktop"), `[Desktop Entry]
Type=Application
Name=${desktopName}
Comment={{comment}}
Exec={{exec}}
Icon={{icon}}
Categories={{categories}}
StartupWMClass={{icon}}
Terminal=false
`);
    writeGenerated(join(output, "src-tauri/generated/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleDisplayName</key><string>${plistName}</string>
  <key>CFBundleName</key><string>${plistName}</string>
</dict></plist>
`);
    writeGenerated(join(output, "src/generated/icon.svg"), svg);
    writeGenerated(join(output, "src/generated/brand.css"), `:root { --brand-accent: ${brand.accent}; }\n`);
    writeGenerated(join(output, "src/generated/brand.ts"), `export const brand = ${JSON.stringify(brand, null, 2)} as const;\n`);
    const edition = { label, summary, licenseTitle, publicUpdates, trialDays, managed: !!managed };
    writeGenerated(join(output, "src/generated/edition.ts"), `export const edition = ${JSON.stringify(edition, null, 2)} as const;\n`);
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await generateBrand();
}
