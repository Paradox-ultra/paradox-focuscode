import { existsSync, readFileSync } from "node:fs";
import { parseConfig } from "../../core/config.ts";
import {
  matchesCompatibility,
  type Profile,
  ProfileManager,
  renderProfile,
  validateProfile,
} from "../../prompts/profiles.ts";
import { EXIT } from "../../shared/constants.ts";
import type { AppContext } from "../context.ts";
import { box, c, confirmYesNo, kv, pad } from "../ui.ts";
import { applyConfigChange, openInEditor } from "./maintenance.ts";
import { copyToClipboard } from "./session.ts";

function vars(ctx: AppContext): Record<string, string> {
  const raw = ctx.args.options.var;
  const out: Record<string, string> = {};
  for (const item of Array.isArray(raw) ? raw : []) {
    const eq = item.indexOf("=");
    if (eq <= 0) throw new Error(`--var must be name=value (got ${item})`);
    out[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return out;
}

export async function cmdProfiles(ctx: AppContext): Promise<number> {
  const mgr = new ProfileManager(ctx.paths.profilesDir);
  const [sub = "list", id, arg2] = ctx.args.positionals;
  const need = (v: string | undefined, usage: string): string => {
    if (!v) throw new Error(`Usage: profiles ${usage}`);
    return v;
  };

  switch (sub) {
    case "list": {
      const list = mgr.list();
      const active = ctx.config.activeProfile;
      const model = ctx.config.providers.active
        ? `${ctx.config.providers.active.provider}/${ctx.config.providers.active.model}`
        : null;
      ctx.print(
        () =>
          box("Prompt profiles (user-authored instructions)", [
            ...list.map(
              (p) =>
                `${active === p.id ? c.white("●") : " "} ${pad(c.white(p.id), 28)} ${pad(p.enabled ? p.name : c.grey(`${p.name} (disabled)`), 30)} ${c.grey(p.origin)}${matchesCompatibility(p, model) ? "" : c.warn(" incompatible")}`,
            ),
            "",
            c.grey("Profiles are your own working instructions. They are not privileged system prompts and"),
            c.grey("cannot override provider policies or model safeguards."),
          ]),
        { active, profiles: list },
      );
      return EXIT.ok;
    }
    case "show": {
      const p = mgr.get(need(id, "show <id>"));
      if (!p) throw new Error(`Profile not found: ${id}`);
      ctx.print(() => JSON.stringify(p, null, 2), p);
      return EXIT.ok;
    }
    case "preview": {
      const p = mgr.get(need(id, "preview <id> [--var name=value]"));
      if (!p) throw new Error(`Profile not found: ${id}`);
      const r = renderProfile(p, vars(ctx));
      ctx.print(() => `${c.grey("─── final prompt ───")}\n${r.text}${c.grey("────────────────────")}`, r);
      if (ctx.flag("copy"))
        ctx.print(
          (await copyToClipboard(r.text)) ? c.ok("Copied to clipboard.") : c.warn("Clipboard unavailable."),
        );
      return EXIT.ok;
    }
    case "create": {
      let newId = id ?? ctx.opt("id");
      let name = ctx.opt("name");
      let instructions = ctx.opt("instructions");
      const file = ctx.opt("file");
      if (file) {
        if (!existsSync(file)) throw new Error(`File not found: ${file}`);
        instructions = readFileSync(file, "utf8");
      }
      if (ctx.interactive) {
        newId ??= await ctx.io.ask("Profile id (lowercase-with-hyphens): ");
        name ??= await ctx.io.ask("Display name: ");
        if (!instructions) {
          process.stdout.write(c.grey("Enter instructions; finish with a single '.' on its own line.\n"));
          const lines: string[] = [];
          while (true) {
            const l = await ctx.io.ask("");
            if (l === ".") break;
            lines.push(l);
          }
          instructions = lines.join("\n");
        }
      }
      const profile = validateProfile({
        id: need(newId, "create <id> --name <name> (--instructions <text> | --file <path>)"),
        name: need(name, "create <id> --name <name> ..."),
        description: ctx.opt("description") ?? "",
        instructions: need(instructions, "create <id> --name <name> --instructions <text>"),
      });
      const saved = mgr.save(profile);
      ctx.logger.info("profile.create", `Created profile ${saved.id}`);
      ctx.print(`${c.ok("Created")} ${saved.id}`, saved);
      return EXIT.ok;
    }
    case "edit": {
      const pid = need(id, "edit <id>");
      if (mgr.isBuiltin(pid))
        throw new Error(`"${pid}" is built-in. Duplicate it first: profiles duplicate ${pid} my-${pid}`);
      const p = mgr.get(pid);
      if (!p) throw new Error(`Profile not found: ${pid}`);
      const path = `${ctx.paths.profilesDir}/${pid}.json`;
      const before = readFileSync(path, "utf8");
      await openInEditor(path);
      try {
        const raw = JSON.parse(readFileSync(path, "utf8"));
        if (raw.id !== pid) throw new Error("The id field cannot be changed while editing.");
        const { origin: _o, ...rest } = { ...validateProfile(raw), origin: null };
        mgr.save(rest as Profile, { overwrite: true });
        ctx.print(c.ok("Profile saved and valid."));
        return EXIT.ok;
      } catch (err) {
        const { writeFileSync } = await import("node:fs");
        writeFileSync(path, before);
        ctx.print(`${c.err((err as Error).message)}\nChanges were reverted.`);
        return EXIT.error;
      }
    }
    case "duplicate": {
      const saved = mgr.duplicate(
        need(id, "duplicate <id> <new-id>"),
        need(arg2, "duplicate <id> <new-id>"),
        ctx.opt("name"),
      );
      ctx.print(`${c.ok("Created")} ${saved.id} from ${id}`, saved);
      return EXIT.ok;
    }
    case "import": {
      const saved = mgr.importFile(need(id, "import <file.json>"), { overwrite: ctx.flag("overwrite") });
      ctx.logger.info("profile.import", `Imported profile ${saved.id}`);
      ctx.print(`${c.ok("Imported")} ${saved.id} (${saved.name})`, saved);
      return EXIT.ok;
    }
    case "export": {
      mgr.exportTo(need(id, "export <id> <file.json>"), need(arg2, "export <id> <file.json>"));
      ctx.print(`${c.ok("Exported")} ${id} to ${arg2}`, { id, path: arg2 });
      return EXIT.ok;
    }
    case "enable":
    case "disable": {
      const p = mgr.setEnabled(need(id, `${sub} <id>`), sub === "enable");
      ctx.print(`${p.id} ${sub}d.`, p);
      return EXIT.ok;
    }
    case "delete": {
      const pid = need(id, "delete <id>");
      if (!(await confirmYesNo(ctx.io, `Delete profile ${pid}?`, ctx.flags.yes))) return EXIT.declined;
      const ok = mgr.delete(pid);
      ctx.print(ok ? `Deleted ${pid}.` : `Profile not found: ${pid}`, { deleted: ok });
      return ok ? EXIT.ok : EXIT.error;
    }
    case "use": {
      const pid = need(id, "use <id>");
      const p = mgr.get(pid);
      if (!p) throw new Error(`Profile not found: ${pid}`);
      if (!p.enabled) throw new Error(`Profile is disabled: ${pid}`);
      return applyConfigChange(ctx, parseConfig({ ...ctx.config, activeProfile: pid }));
    }
    case "clear":
      return applyConfigChange(ctx, parseConfig({ ...ctx.config, activeProfile: null }));
    case "validate": {
      const results = mgr.validateAll();
      ctx.print(
        () =>
          results.length
            ? results
                .map((r) => (r.error ? `${c.err("✖")} ${r.file}\n  ${r.error}` : `${c.ok("✔")} ${r.file}`))
                .join("\n")
            : "No user profiles to validate.",
        { results },
      );
      return results.some((r) => r.error) ? EXIT.error : EXIT.ok;
    }
    default:
      throw new Error(
        `Unknown profiles subcommand: ${sub}\n${kv("Subcommands", "list, show, preview, create, edit, duplicate, import, export, enable, disable, delete, use, clear, validate")}`,
      );
  }
}
