import type { codexShortcutLocales } from './codex-shortcut-messages.js';

const legacyActions = {
  en: 'Send messages',
  ru: 'Отправка сообщений',
  'zh-CN': '发送消息',
  fr: 'Envoi de messages',
  de: 'Nachrichten senden',
  it: 'Invio di messaggi',
  es: 'Enviar mensajes',
  kk: 'Хабар жіберу',
  ja: 'メッセージの送信',
  'pt-BR': 'Envio de mensagens',
  ko: '메시지 보내기',
  tr: 'Mesaj gönderme',
  pl: 'Wysyłanie wiadomości',
  nl: 'Berichten versturen',
  uk: 'Надсилання повідомлень',
} satisfies Record<(typeof codexShortcutLocales)[number], string>;

export const codexChatHookMatcher = '^mcp__ncf_agent_interconnect__agent_(connect|send)$';
export const legacyCodexSendHookMatcher = '^mcp__ncf_agent_interconnect__agent_send$';

const actions: typeof legacyActions = {
  en: 'Connect chats and send messages',
  ru: 'Подключение чатов и отправка сообщений',
  'zh-CN': '连接聊天并发送消息',
  fr: 'Connexion des conversations et envoi de messages',
  de: 'Chats verbinden und Nachrichten senden',
  it: 'Collegamento delle chat e invio di messaggi',
  es: 'Conectar chats y enviar mensajes',
  kk: 'Чаттарды қосу және хабар жіберу',
  ja: 'チャットの接続とメッセージの送信',
  'pt-BR': 'Conectar conversas e enviar mensagens',
  ko: '채팅 연결 및 메시지 보내기',
  tr: 'Sohbetleri bağlama ve mesaj gönderme',
  pl: 'Łączenie czatów i wysyłanie wiadomości',
  nl: 'Chats verbinden en berichten versturen',
  uk: 'Підключення чатів і надсилання повідомлень',
};
export function codexSendHookLabel(locale: string) {
  const language = locale.replaceAll('_', '-').split('-')[0].toLowerCase();
  const key = language === 'pt' ? 'pt-BR' : language === 'zh' ? 'zh-CN' : language;
  return (
    'NCF Agent Interconnect — ' +
    (Object.hasOwn(actions, key) ? actions[key as keyof typeof actions] : actions.en)
  );
}

export function isGeneratedCodexSendHookLabel(value: unknown): boolean {
  return (
    Object.values(legacyActions).some((action) => 'NCF Agent Interconnect — ' + action === value) ||
    Object.keys(actions).some((locale) => codexSendHookLabel(locale) === value)
  );
}
