import type { codexShortcutLocales } from './codex-shortcut-messages.js';

const actions = {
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

export function codexSendHookLabel(locale: string) {
  const language = locale.replaceAll('_', '-').split('-')[0].toLowerCase();
  const key = language === 'pt' ? 'pt-BR' : language === 'zh' ? 'zh-CN' : language;
  return (
    'NCF Agent Interconnect — ' +
    (Object.hasOwn(actions, key) ? actions[key as keyof typeof actions] : actions.en)
  );
}

export function isGeneratedCodexSendHookLabel(value: unknown): boolean {
  return Object.keys(actions).some((locale) => codexSendHookLabel(locale) === value);
}
