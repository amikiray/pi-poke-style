#!/usr/bin/env node
import {
  clearPokeScope,
  getControlSnapshot,
  listModels,
  patchModuleConfig,
  patchPokeConfig,
  switchModel,
  switchPersona,
} from "../src/control.ts";

function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        flags[arg.slice(2)] = argv[++i];
      } else {
        flags[arg.slice(2)] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function parsePokeScopeField(rawKey, rawVal) {
  const keyLower = rawKey.trim().toLowerCase();
  const val = rawVal.trim();
  const valLower = val.toLowerCase();

  const fieldMap = {
    persona: "persona",
    model: "model",
    enabled: "enabled",
    bubbles: "bubbles",
    steer: "steer",
    ack: "slowAck",
    slowack: "slowAck",
    progress: "progressBubbles",
    progressbubbles: "progressBubbles",
    punct: "normalizePunctuation",
    normalizepunctuation: "normalizePunctuation",
  };
  const field = fieldMap[keyLower];
  if (!field) {
    throw new Error(
      `Unknown poke scope field "${rawKey}". Supported: persona, model, enabled, bubbles, steer, ack, progress, punct.`,
    );
  }

  if (valLower === "clear" || valLower === "inherit") {
    return { field, value: undefined };
  }

  if (field === "persona") {
    if (valLower === "none" || valLower === "off" || valLower === "null" || valLower === "default") {
      return { field, value: null };
    }
    return { field, value: val };
  }

  if (field === "model") {
    if (
      valLower === "none" ||
      valLower === "null" ||
      valLower === "baseline" ||
      valLower === "default"
    ) {
      return { field, value: null };
    }
    return { field, value: val };
  }

  if (field === "progressBubbles") {
    if (valLower === "bubbles") return { field, value: true };
    if (valLower === "ack" || valLower === "quiet") return { field, value: false };
  }

  if (valLower === "true" || valLower === "on" || valLower === "1") {
    return { field, value: true };
  }
  if (valLower === "false" || valLower === "off" || valLower === "0") {
    return { field, value: false };
  }
  throw new Error(`Expected on|off|clear for "${rawKey}", got "${rawVal}".`);
}

function parseModuleValue(rawVal) {
  const val = rawVal.trim();
  const lower = val.toLowerCase();
  if (lower === "clear" || lower === "inherit") return undefined;
  if (lower === "null") return null;
  if (/^-?\d+$/.test(val)) return Number(val);
  return val;
}

async function main() {
  const { positional, flags } = parseCliArgs(process.argv.slice(2));
  const agentDir = typeof flags["agent-dir"] === "string" ? flags["agent-dir"] : undefined;
  const scope = typeof flags.scope === "string" ? flags.scope : undefined;
  const persona = typeof flags.persona === "string" ? flags.persona : undefined;
  const asJson = flags.json === true;

  const cmd = (positional[0] ?? "status").toLowerCase();

  if (cmd === "status") {
    const snap = getControlSnapshot({ scope, agentDir });
    if (asJson) {
      console.log(JSON.stringify(snap, null, 2));
      return;
    }
    console.log(`agentDir: ${snap.agentDir}`);
    if (snap.lastScopeKey) {
      console.log(`lastScope: ${snap.lastScopeKey}`);
    }
    console.log(`enabled: ${snap.effective.enabled} (scope: ${snap.effective.scopeKey})`);
    console.log(
      `persona: ${
        snap.activePersona
          ? `${snap.activePersona.id} (${snap.activePersona.displayName})`
          : snap.effective.persona ?? "none"
      }`,
    );
    console.log(`model: ${snap.model.activeSpec ?? "host-default"}`);
    if (snap.config.scopes) {
      console.log(`scopes: ${JSON.stringify(snap.config.scopes)}`);
    }
    return;
  }

  if (cmd === "persona") {
    const target = positional[1];
    if (!target || target === "list") {
      const snap = getControlSnapshot({ scope, agentDir });
      if (asJson) {
        console.log(JSON.stringify(snap.personas, null, 2));
        return;
      }
      for (const p of snap.personas) {
        const mark = snap.effective.persona === p.id ? "*" : " ";
        const m = p.model ? ` [model=${p.thinking ? `${p.model}:${p.thinking}` : p.model}]` : "";
        console.log(`${mark} ${p.id} (${p.displayName}, ${p.source})${m}`);
      }
      return;
    }
    const snap = await switchPersona(target === "none" ? null : target, { scope, agentDir });
    console.log(
      asJson
        ? JSON.stringify(snap, null, 2)
        : `persona -> ${snap.effective.persona ?? "none"} (${scope ?? "global"})`,
    );
    return;
  }

  if (cmd === "model" || cmd === "models") {
    const target = positional[1];
    if (!target || target === "list") {
      const models = listModels({ agentDir });
      if (asJson) {
        console.log(JSON.stringify(models, null, 2));
        return;
      }
      for (const m of models) {
        const mark = m.isDefault ? "*" : " ";
        const th = m.configuredThinking ? `:${m.configuredThinking}` : "";
        console.log(`${mark} ${m.canonicalId}${th}${m.name ? ` (${m.name})` : ""}`);
      }
      return;
    }
    const snap = await switchModel(target === "clear" ? null : target, {
      scope,
      persona,
      allowUnlisted: flags["allow-unlisted"] === true,
      agentDir,
    });
    console.log(
      asJson
        ? JSON.stringify(snap, null, 2)
        : `model updated (${persona ? `persona=${persona}` : scope ? `scope=${scope}` : `default=${snap.model.activeSpec ?? target}`})`,
    );
    return;
  }

  if (cmd === "scope") {
    const sub = (positional[1] ?? "list").toLowerCase();
    if (sub === "clear") {
      const key = positional[2] ?? scope ?? "all";
      const snap = await clearPokeScope(key, { agentDir });
      console.log(asJson ? JSON.stringify(snap, null, 2) : `cleared scope: ${key}`);
      return;
    }
    if (sub === "set" && positional.length >= 4) {
      const key = positional[2];
      const patch = {};
      for (const kv of positional.slice(3)) {
        const eq = kv.indexOf("=");
        if (eq <= 0) throw new Error(`Invalid token "${kv}". Expected field=value.`);
        const parsed = parsePokeScopeField(kv.slice(0, eq), kv.slice(eq + 1));
        patch[parsed.field] = parsed.value;
      }
      const snap = await patchPokeConfig(patch, { scope: key, agentDir });
      console.log(asJson ? JSON.stringify(snap, null, 2) : `updated scope: ${key}`);
      return;
    }
    const snap = getControlSnapshot({ agentDir });
    console.log(JSON.stringify(snap.config.scopes ?? {}, null, 2));
    return;
  }

  if (cmd === "module" && positional.length >= 3) {
    const modId = positional[1];
    if (modId !== "poke" && modId !== "memewiki" && modId !== "moegirl") {
      throw new Error(`Unknown module "${modId}". Expected poke | memewiki | moegirl.`);
    }
    const patch = {};
    for (const kv of positional.slice(2)) {
      const eq = kv.indexOf("=");
      if (eq <= 0) throw new Error(`Invalid token "${kv}". Expected field=value.`);
      if (modId === "poke" && scope && scope.toLowerCase() !== "global") {
        const parsed = parsePokeScopeField(kv.slice(0, eq), kv.slice(eq + 1));
        patch[parsed.field] = parsed.value;
      } else if (modId === "poke") {
        const k = kv.slice(0, eq).trim();
        const v = kv.slice(eq + 1).trim();
        const vl = v.toLowerCase();
        const dot = k.indexOf(".");
        if (
          dot > 0 &&
          ["telegram", "onebot", "wechat", "web"].includes(k.slice(0, dot).toLowerCase())
        ) {
          const plat = k.slice(0, dot).toLowerCase();
          const subRaw = k.slice(dot + 1);
          const parsedSub = parsePokeScopeField(subRaw, v);
          patch[plat] = { ...(patch[plat] ?? {}), [parsedSub.field]: parsedSub.value };
        } else if (k === "persona") {
          patch.persona = vl === "none" || vl === "off" || vl === "null" ? null : v;
        } else if (vl === "true" || vl === "on" || vl === "1") {
          patch[k] = true;
        } else if (vl === "false" || vl === "off" || vl === "0") {
          patch[k] = false;
        } else {
          patch[k] = parseModuleValue(v);
        }
      } else {
        patch[kv.slice(0, eq).trim()] = parseModuleValue(kv.slice(eq + 1));
      }
    }
    const out = await patchModuleConfig(modId, patch, { scope, agentDir });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  console.error(
    "Usage:\n  poke-ctl status [--scope <k>] [--agent-dir <dir>] [--json]\n  poke-ctl persona [list|<id|none>] [--scope <k>]\n  poke-ctl model [list|<spec|clear>] [--scope <k>|--persona <id>]\n  poke-ctl scope [list|set <k> <field=val>...|clear [k|all]]\n  poke-ctl module <poke|memewiki|moegirl> <field=val>... [--scope <k>]",
  );
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
