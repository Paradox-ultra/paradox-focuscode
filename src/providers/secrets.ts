import { type CaptureRunner, runCapture } from "../core/exec.ts";

/**
 * API keys are resolved from environment variables first, then from Windows Credential Manager entries
 * created by `paradox-focuscode secrets set`. Keys are never written to config files or logs.
 * Credential Manager is accessed through the documented advapi32 Cred* APIs via Windows PowerShell;
 * the secret travels over stdin/stdout pipes only, never on a command line.
 */

export const CRED_PREFIX = "ParadoxFocusCode:";

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class PfcCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWriteW(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  public static string Read(string t) {
    IntPtr p;
    if (!CredReadW(t, 1, 0, out p)) return null;
    try {
      var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      if (c.CredentialBlobSize == 0) return "";
      return Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2);
    } finally { CredFree(p); }
  }
  public static void Write(string t, string secret) {
    var b = Encoding.Unicode.GetBytes(secret);
    var c = new CREDENTIAL();
    c.Type = 1; c.TargetName = t; c.UserName = "paradox-focuscode"; c.Persist = 2;
    c.CredentialBlobSize = b.Length; c.CredentialBlob = Marshal.AllocHGlobal(b.Length);
    try {
      Marshal.Copy(b, 0, c.CredentialBlob, b.Length);
      if (!CredWriteW(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static bool Delete(string t) { return CredDeleteW(t, 1, 0); }
}
"@
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
$out = @{}
if ($req.op -eq 'read') {
  foreach ($t in $req.targets) { $v = [PfcCred]::Read([string]$t); if ($v -ne $null) { $out[[string]$t] = $v } }
} elseif ($req.op -eq 'write') {
  [PfcCred]::Write([string]$req.target, [string]$req.secret); $out['ok'] = $true
} elseif ($req.op -eq 'delete') {
  $out['ok'] = [PfcCred]::Delete([string]$req.target)
}
[Console]::Out.Write(($out | ConvertTo-Json -Compress))
`;

export interface SecretStore {
  get(envVar: string): string | undefined;
  /** Where a credential came from, without revealing it. */
  sourceOf(envVar: string): "env" | "credential-manager" | null;
}

export interface CredentialBackend {
  available: boolean;
  read(targets: string[]): Promise<Record<string, string>>;
  write(target: string, secret: string): Promise<void>;
  remove(target: string): Promise<boolean>;
}

export function windowsCredentialBackend(
  run: CaptureRunner = runCapture,
  platform = process.platform,
): CredentialBackend {
  const call = async (payload: object): Promise<Record<string, unknown>> => {
    const res = await run(
      {
        file: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-Command", PS_SCRIPT],
        display: "powershell.exe (Credential Manager)",
      },
      { input: JSON.stringify(payload), timeoutMs: 30_000 },
    );
    if (res.code !== 0 || res.error) {
      throw new Error(
        `Credential Manager call failed: ${res.error ?? res.stderr.split("\n")[0] ?? `exit ${res.code}`}`,
      );
    }
    const text = res.stdout.trim();
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  };
  return {
    available: platform === "win32",
    async read(targets) {
      if (platform !== "win32" || targets.length === 0) return {};
      const out = await call({ op: "read", targets });
      return Object.fromEntries(Object.entries(out).filter(([, v]) => typeof v === "string")) as Record<
        string,
        string
      >;
    },
    async write(target, secret) {
      if (platform !== "win32") throw new Error("Credential Manager storage is only available on Windows");
      await call({ op: "write", target, secret });
    },
    async remove(target) {
      if (platform !== "win32") return false;
      const out = await call({ op: "delete", target });
      return out.ok === true;
    },
  };
}

/** Load credentials for the given env-var names: environment first, then Credential Manager. */
export async function loadSecretStore(
  envVars: string[],
  env: NodeJS.ProcessEnv = process.env,
  backend: CredentialBackend = windowsCredentialBackend(),
): Promise<SecretStore> {
  const fromEnv = new Map<string, string>();
  for (const v of envVars) {
    const val = env[v];
    if (val && val.trim() !== "") fromEnv.set(v, val.trim());
  }
  const missing = envVars.filter((v) => !fromEnv.has(v));
  let fromCred: Record<string, string> = {};
  if (backend.available && missing.length) {
    try {
      const raw = await backend.read(missing.map((v) => CRED_PREFIX + v));
      fromCred = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.slice(CRED_PREFIX.length), v]));
    } catch {
      fromCred = {};
    }
  }
  return {
    get: (v) => fromEnv.get(v) ?? (fromCred[v] || undefined),
    sourceOf: (v) => (fromEnv.has(v) ? "env" : fromCred[v] ? "credential-manager" : null),
  };
}

export const emptySecretStore: SecretStore = { get: () => undefined, sourceOf: () => null };
