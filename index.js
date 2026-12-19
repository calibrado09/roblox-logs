const fs = require('fs');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
const STYLES = {
  acceptjoinrequest: { title: '✅ Entrada aceita', color: 0x2ecc71, actorLabel: 'Aceito por' },
  declinejoinrequest: { title: '❌ Entrada recusada', color: 0xe67e22, actorLabel: 'Recusado por' },
  removemember: { title: '🚪 Membro removido', color: 0xe74c3c, actorLabel: 'Removido por' },
  changerank: { title: '🔁 Cargo alterado', color: 0x3498db, actorLabel: 'Alterado por' },
};
function allowedActions() {
  const raw = (process.env.ACTIONS || '').trim();
  if (raw.toLowerCase() === 'all') return null;
  if (!raw) return new Set(Object.keys(STYLES));
  return new Set(raw.split(',').map(norm).filter(Boolean));
}
function loadConfig() {
  if (process.env.CONFIG) return JSON.parse(process.env.CONFIG);
  if (process.env.GROUP_ID && process.env.WEBHOOK_URL) {
    return [{ groupId: process.env.GROUP_ID, webhook: process.env.WEBHOOK_URL }];
  }
  throw new Error('Defina CONFIG (JSON) ou GROUP_ID + WEBHOOK_URL.');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(url, { auth = false, tries = 4 } = {}) {
  for (let i = 0; i < tries; i++) {
    const headers = { Accept: 'application/json' };
    if (auth) headers.Cookie = `.ROBLOSECURITY=${process.env.ROBLOX_COOKIE}`;
    const res = await fetch(url, { headers });
    if (res.status === 429) {
      await sleep(5000 * (i + 1));
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Roblox recusou (${res.status}) em ${url}. Cookie invalido ou sem permissao de ver o audit log.`);
    }
    if (!res.ok) throw new Error(`Erro ${res.status} em ${url}`);
    return res.json();
  }
  throw new Error(`Muitas tentativas (429) em ${url}`);
}
async function postWebhook(url, embeds) {
  for (let i = 0; i < embeds.length; i += 10) {
    const body = JSON.stringify({ embeds: embeds.slice(i, i + 10) });
    if (process.env.DRY_RUN === '1') {
      console.log('[DRY_RUN] webhook:', body);
      continue;
    }
    for (let t = 0; t < 4; t++) {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      if (res.status === 429) {
        const j = await res.json().catch(() => ({}));
        await sleep(Math.ceil((j.retry_after || 2) * 1000) + 250);
        continue;
      }
      if (!res.ok) throw new Error(`Webhook respondeu ${res.status}`);
      break;
    }
    await sleep(500);
  }
}
const profile = (id) => `https://www.roblox.com/users/${id}/profile`;
const userLink = (name, id) => (id ? `[${name || id}](${profile(id)}) · ID: \`${id}\`` : String(name || '?'));
async function currentRole(userId, groupId) {
  try {
    const j = await getJson(`https://groups.roblox.com/v2/users/${userId}/groups/roles?includeLocked=true`);
    const g = (j.data || []).find((x) => String(x.group.id) === String(groupId));
    return g ? g.role.name : null;
  } catch {
    return null;
  }
}
async function buildEmbed(entry, groupId, groupName) {
  const type = norm(entry.actionType);
  const style = STYLES[type] || { title: `📋 ${entry.actionType}`, color: 0x95a5a6, actorLabel: 'Por' };
  const d = entry.description || {};
  const actor = entry.actor && entry.actor.user ? entry.actor.user : {};
  const actorRole = entry.actor && entry.actor.role ? entry.actor.role.name : null;
  const targetId = d.TargetId || d.targetId;
  const targetName = d.TargetName || d.targetName;
  const fields = [];
  if (targetId || targetName) fields.push({ name: 'Usuário', value: userLink(targetName, targetId) });
  fields.push({ name: 'Grupo', value: groupName || String(groupId) });
  if (type === 'changerank') {
    const from = d.OldRoleSetName || d.oldRoleSetName;
    const to = d.NewRoleSetName || d.newRoleSetName;
    if (from || to) fields.push({ name: 'Cargo', value: `${from || '?'} → ${to || '?'}` });
  } else if (type === 'acceptjoinrequest') {
    const role = d.NewRoleSetName || d.RoleSetName || (targetId ? await currentRole(targetId, groupId) : null);
    if (role) fields.push({ name: 'Cargo', value: role });
  } else if (type === 'removemember') {
    const role = d.OldRoleSetName || d.RoleSetName;
    if (role) fields.push({ name: 'Cargo que tinha', value: role });
  } else if (!STYLES[type]) {
    fields.push({ name: 'Detalhes', value: '```json\n' + JSON.stringify(d).slice(0, 900) + '\n```' });
  }
  fields.push({
    name: style.actorLabel,
    value: userLink(actor.username || actor.displayName, actor.userId) + (actorRole ? ` · ${actorRole}` : ''),
  });
  return { title: style.title, color: style.color, fields, timestamp: entry.created };
}
const hashOf = (e) =>
  require('crypto').createHash('sha256').update([e.created, e.actionType, e.actor && e.actor.user && e.actor.user.userId, JSON.stringify(e.description || {})].join('|')).digest('hex').slice(0, 24);

async function fetchEntries(groupId, seen, maxPages = 3) {
  const out = [];
  let cursor = '';
  for (let p = 0; p < maxPages; p++) {
    const url =
      `https://groups.roblox.com/v1/groups/${groupId}/audit-log?limit=100&sortOrder=Desc` +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const j = await getJson(url, { auth: true });
    const page = j.data || [];
    out.push(...page);
    const hitSeen = page.some((e) => seen.has(hashOf(e)));
    if (hitSeen || !j.nextPageCursor) break;
    cursor = j.nextPageCursor;
  }
  return out;
}
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(process.env.STATE_FILE || 'state.json', 'utf8'));
  } catch {
    return { groups: {} };
  }
}
const saveState = (s) => fs.writeFileSync(process.env.STATE_FILE || 'state.json', JSON.stringify(s));
async function processGroup(cfg, state) {
  const gid = String(cfg.groupId);
  const g = (state.groups[gid] = state.groups[gid] || { seen: [], init: false });
  const seen = new Set(g.seen);
  const entries = await fetchEntries(gid, seen);
  if (!g.init) {
    entries.forEach((e) => seen.add(hashOf(e)));
    g.init = true;
    g.seen = [...seen].slice(-500);
    console.log(`[${gid}] primeira execucao, ${entries.length} registros marcados como vistos.`);
    return;
  }
  const allowed = allowedActions();
  const fresh = entries.filter((e) => !seen.has(hashOf(e))).reverse();
  if (!fresh.length) return;
  let groupName = cfg.name;
  if (!groupName) {
    try {
      groupName = (await getJson(`https://groups.roblox.com/v1/groups/${gid}`)).name;
    } catch {
      groupName = gid;
    }
  }
  const embeds = [];
  for (const e of fresh) {
    seen.add(hashOf(e));
    if (allowed && !allowed.has(norm(e.actionType))) continue;
    embeds.push(await buildEmbed(e, gid, groupName));
  }
  if (embeds.length) await postWebhook(cfg.webhook, embeds);
  g.seen = [...seen].slice(-500);
  console.log(`[${gid}] ${embeds.length} evento(s) enviados.`);
}
async function runOnce() {
  if (!process.env.ROBLOX_COOKIE) throw new Error('Defina ROBLOX_COOKIE.');
  const config = loadConfig();
  const state = loadState();
  let failed = false;
  for (const cfg of config) {
    try {
      await processGroup(cfg, state);
    } catch (err) {
      failed = true;
      console.error(`[${cfg.groupId}] erro:`, err.message);
    }
    saveState(state);
  }
  return !failed;
}
async function main() {
  if (process.env.ONCE === '1') {
    const ok = await runOnce();
    process.exit(ok ? 0 : 1);
  }
  const interval = Number(process.env.INTERVAL_SECONDS || 60) * 1000;
  for (;;) {
    try {
      await runOnce();
    } catch (err) {
      console.error('erro:', err.message);
    }
    await sleep(interval);
  }
}
if (require.main === module) main();
module.exports = { processGroup, buildEmbed, hashOf, norm };
