export function parseSlashCommand(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('/')) return null;
  const m = /^\/([a-z0-9][a-z0-9_-]{0,23})(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!m) return null;
  return { command: m[1].toLowerCase(), args: (m[2] || '').trim() };
}

export async function tryExecuteSlashCommand({ text, chatId, api, onMessage, onTask, showToast }) {
  const parsed = parseSlashCommand(text);
  if (!parsed || !chatId) return false;
  try {
    const res = await api('/bots/execute', {
      method: 'POST',
      body: JSON.stringify({
        chat_id: chatId,
        command: parsed.command,
        args: parsed.args,
      }),
    });
    if (res?.message && onMessage) onMessage(res.message);
    if (res?.task && onTask) onTask(res.task);
    if (res?.reply && showToast && (res.ephemeral || !res.message)) {
      showToast(String(res.reply).slice(0, 220));
    }
    return true;
  } catch (err) {
    if (err && err.status === 404) return false;
    if (showToast) showToast(err?.message || 'Ошибка выполнения slash-команды');
    return true;
  }
}
