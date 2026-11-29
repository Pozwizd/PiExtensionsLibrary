export const HOST_COMMANDS = [
  { name: 'tree', description: 'Browse and navigate session branches' },
  { name: 'model', description: 'Select model or /model provider/id' },
  { name: 'thinking', description: 'Select reasoning level or /thinking high' },
  { name: 'resume', description: 'Resume a shared Pi session for this project' },
  { name: 'name', description: 'Rename session: /name title' },
  { name: 'new', description: 'Create a new Stage session' },
  { name: 'clone', description: 'Copy the current branch into a new session' },
  { name: 'compact', description: 'Compact context; optional instructions' },
  { name: 'settings', description: 'Open Pi settings' },
  { name: 'login', description: 'Provider login, including OAuth subscriptions' },
  { name: 'logout', description: 'Remove a stored Pi provider login' },
].map((command) => ({ ...command, source: 'stage' }));

export function availableCommands(session) {
  const merged = new Map();
  for (const command of session.extensionRunner?.getRegisteredCommands?.() ?? []) {
    merged.set(command.invocationName, { name: command.invocationName, description: command.description, source: 'extension' });
  }
  for (const template of session.promptTemplates ?? []) {
    if (!merged.has(template.name)) merged.set(template.name, { name: template.name, description: template.description, source: 'prompt' });
  }
  for (const skill of session.resourceLoader?.getSkills?.().skills ?? []) {
    const name = `skill:${skill.name}`;
    merged.set(name, { name, description: skill.description, source: 'skill' });
  }
  for (const command of HOST_COMMANDS) merged.set(command.name, command);
  return [...merged.values()];
}

export function parseHostCommand(text, commands) {
  if (!text.startsWith('/')) return null;
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
  const name = match?.[1];
  const args = (match?.[2] || '').trim();
  const command = commands.find((item) => item.name === name);
  if (!command) throw new Error(`UNSUPPORTED_COMMAND: /${name || ''}`);
  if (command.source !== 'stage') return null;
  if (['tree', 'resume', 'new', 'clone', 'settings'].includes(name) && args) throw new Error(`COMMAND_TAKES_NO_ARGUMENTS: /${name}`);
  if (name === 'tree') return { tree: true };
  if (name === 'settings') return { picker: 'settings' };
  if (['login', 'logout'].includes(name)) {
    if (!args) return { picker: 'accounts' };
    const [providerId, method, extra] = args.split(/\s+/);
    if (extra || (name === 'logout' && method) || (method && !['oauth', 'api_key'].includes(method))) throw new Error('INVALID_AUTH_COMMAND');
    return { action: name, providerId, ...(name === 'login' ? { method: method || 'oauth' } : {}) };
  }
  if (['model', 'thinking', 'resume', 'name'].includes(name) && !args) return { picker: name };
  if (name === 'model') {
    const slash = args.indexOf('/');
    if (slash < 1 || slash === args.length - 1) throw new Error('EXPECTED_PROVIDER_MODEL');
    return { action: 'model', provider: args.slice(0, slash), modelId: args.slice(slash + 1) };
  }
  if (name === 'thinking') return { action: name, level: args };
  if (name === 'name') return { action: name, name: args };
  if (name === 'compact') return { action: name, text: args || undefined };
  return { action: name };
}
