import { mergePlaybook, validatePlaybook, verifySave } from '../core/playbook.js';
import { loginMetadata, referencedLogins } from './logins.js';

const endpoint = 'https://api.meetstream.ai/api/v1/mia';
export const keySetting = 'apiKey';

function validateId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9_-]+$/i.test(id)) throw new Error('Choose a valid AgentConfigID.');
}

export function miaClient(apiKey, fetchImpl = fetch) {
  if (!apiKey?.trim()) throw new Error('Set your MeetStream API key in Options.');
  async function request(method, body) {
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method,
        headers: { Authorization: `Token ${apiKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(30_000)
      });
    } catch {
      throw new Error(`MeetStream ${method} request failed.`);
    }
    if (!response.ok) throw new Error(`MeetStream ${method} failed (HTTP ${response.status}).`);
    return response;
  }

  async function list() {
    const response = await request('GET');
    const data = await response.json().catch(() => null);
    if (!Array.isArray(data?.agent_configs)) throw new Error('MeetStream returned an invalid agent list.');
    return data.agent_configs;
  }

  return {
    list,
    async get(id) {
      const config = (await list()).find(agent => agent?.AgentConfigID === id);
      if (!config) throw new Error('AgentConfigID was not found.');
      if (!config.Agent || typeof config.Agent !== 'object' || Array.isArray(config.Agent)) {
        throw new Error('The stored Agent section is invalid.');
      }
      return config;
    },
    async create(body) {
      const response = await request('POST', body);
      const data = await response.json().catch(() => null);
      if (typeof data?.agent_config_id !== 'string' || !/^[a-z0-9_-]+$/i.test(data.agent_config_id)) {
        throw new Error('MeetStream accepted the create request but returned no valid new agent ID. Check the dashboard before retrying.');
      }
      return data.agent_config_id;
    },
    async put(id, agent) {
      await request('PUT', { agent_config_id: id, agent });
    }
  };
}

const hasLogins = (agent, names) => names.every(name => agent?.logins?.some?.(login => login?.name === name));

// Add a new login's metadata unless the agent already has one with that name.
function withLogin(agent, newLogin) {
  const logins = Array.isArray(agent.logins) ? agent.logins : [];
  if (!newLogin || logins.some(login => login?.name === newLogin.name)) return agent;
  return { ...agent, logins: [...logins, loginMetadata(newLogin)] };
}

export async function createAgentWithPlaybook(playbook, { templateId, name = playbook?.name, api, confirm, newLogin }) {
  validatePlaybook(playbook);
  validateId(templateId);
  const agentName = typeof name === 'string' && name.trim();
  if (!agentName) throw new Error('Enter a name for the new agent.');

  const template = await api.get(templateId);
  const { Mode, Model, Voice, Transcriber, WakeWord } = template;
  if (!['pipeline', 'realtime'].includes(Mode) || !Model || typeof Model !== 'object' || Array.isArray(Model)) {
    throw new Error('The template is missing a valid mode or model.');
  }
  const agent = { ...template.Agent, playbooks: [playbook] };
  // Copy only the referenced logins' metadata. Saved passwords are matched by login name.
  const names = referencedLogins(playbook);
  const available = withLogin(template.Agent, newLogin).logins ?? [];
  const logins = names.map(login => available.find(entry => entry?.name === login)).filter(Boolean).map(loginMetadata);
  if (logins.length !== names.length) throw new Error('A referenced login is missing. Choose New login or a login on the template agent.');
  if (logins.length) agent.logins = logins;
  else delete agent.logins;
  const tools = Array.isArray(template.Agent.tools) ? template.Agent.tools : [];
  agent.tools = [...new Set([...tools, 'screen'])];
  if (!await confirm({ template, name: agentName })) throw new Error('Save cancelled.');

  const id = await api.create({
    agent_name: agentName, mode: Mode, model: Model,
    ...(Voice == null ? {} : { voice: Voice }),
    ...(Transcriber == null ? {} : { transcriber: Transcriber }),
    ...(WakeWord == null ? {} : { wake_word: WakeWord }),
    agent
  });
  let saved;
  try {
    if (id !== templateId) saved = (await api.get(id)).Agent;
  } catch {
    // A missing result or unsuccessful read does not verify a create request.
  }
  if (saved?.playbooks?.length !== 1 || !verifySave({}, saved, playbook) || !hasLogins(saved, names) ||
      !Array.isArray(saved.tools) || !saved.tools.includes('screen')) {
    throw new Error(`The new agent could not be verified. Check the dashboard for agent ID ${id} before retrying.`);
  }
  return { id, name: agentName, logins: names };
}

const prefix = id => `agent-backup:${id}:`;

async function listBackups(storage, id) {
  const entries = await storage.get(null);
  return Object.keys(entries).filter(key => key.startsWith(prefix(id)))
    .sort().reverse().map(key => ({ key, backup: entries[key] }));
}

async function keepBackup(storage, before, now) {
  const key = `${prefix(before.AgentConfigID)}${now().toISOString()}:${crypto.randomUUID()}`;
  const old = await listBackups(storage, before.AgentConfigID);
  await storage.set({ [key]: before });
  const expired = old.slice(4).map(entry => entry.key);
  if (expired.length) await storage.remove(expired);
  return key;
}

async function assertUnchanged(api, config) {
  const current = await api.get(config.AgentConfigID);
  if (typeof config.UpdatedAt !== 'string' || !config.UpdatedAt || current.UpdatedAt !== config.UpdatedAt) {
    throw new Error('The agent changed during confirmation. Refresh and try again.');
  }
}

export async function savePlaybook(playbook, { id, api, storage, confirm, newLogin, now = () => new Date() }) {
  validatePlaybook(playbook);
  validateId(id);
  const before = await api.get(id);
  const backupKey = await keepBackup(storage, before, now);
  const agent = mergePlaybook(withLogin(before.Agent, newLogin), playbook);
  const keptLogins = (agent.logins ?? []).map(login => login?.name);
  if (!await confirm({ config: before, before: agent.playbooks.length - 1, after: agent.playbooks.length })) {
    throw new Error('Save cancelled.');
  }
  await assertUnchanged(api, before);
  await api.put(id, agent);

  let verified = false;
  try {
    const saved = (await api.get(id)).Agent;
    verified = verifySave(before.Agent, saved, playbook) && hasLogins(saved, keptLogins);
  } catch {
    // An unsuccessful GET also means the write could not be verified.
  }
  if (!verified) {
    try {
      await api.put(id, before.Agent);
    } catch {
      throw new Error('Save verification failed and the restore request failed. The local backup is still available.');
    }
    throw new Error('Save verification failed. The agent was restored from backup.');
  }
  return backupKey;
}

export async function restoreLastBackup({ id, api, storage, confirm }) {
  validateId(id);
  const [latest] = await listBackups(storage, id);
  const backup = latest?.backup;
  if (backup?.AgentConfigID !== id || !backup.Agent || typeof backup.Agent !== 'object' || Array.isArray(backup.Agent)) {
    throw new Error('No valid local backup is available for this agent.');
  }
  const current = await api.get(id);
  if (!await confirm({ config: current, before: current.Agent.playbooks?.length ?? 0,
    after: backup.Agent.playbooks?.length ?? 0 })) throw new Error('Restore cancelled.');
  await assertUnchanged(api, current);
  await api.put(id, backup.Agent);
}
