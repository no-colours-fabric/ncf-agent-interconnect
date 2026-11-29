import type { Locale } from './index.js';
import type { CodexSendHookState } from '../../shared/mcp-setup.js';

export const sendHookMessages = {
  en: {
    trusted: 'ChatGPT has granted permission to send from this profile.',
    review:
      'To send messages, open Hooks in ChatGPT and choose Trust for the NCF handler (codex-send-hook.js).',
    disabled:
      'To send messages, enable the NCF handler (codex-send-hook.js) in ChatGPT Settings → Hooks.',
    unknown:
      'Sending permission could not be verified. Open ChatGPT with the selected profile and check again.',
    open: 'Open ChatGPT settings',
  },
  ru: {
    trusted: 'ChatGPT разрешил отправку из этого профиля.',
    review:
      'Чтобы отправлять сообщения, откройте «Хуки» в ChatGPT и нажмите «Доверять» у обработчика NCF (codex-send-hook.js).',
    disabled:
      'Чтобы отправлять сообщения, включите обработчик NCF (codex-send-hook.js) в ChatGPT → Настройки → Хуки.',
    unknown:
      'Не удалось проверить разрешение на отправку. Откройте ChatGPT в выбранном профиле и проверьте снова.',
    open: 'Открыть настройки ChatGPT',
  },
  'zh-CN': {
    trusted: 'ChatGPT 已允许从此配置文件发送消息。',
    review:
      '要发送消息，请在 ChatGPT 中打开“钩子”，然后为 NCF 处理程序 (codex-send-hook.js) 选择“信任”。',
    disabled: '要发送消息，请在 ChatGPT 设置的“钩子”中启用 NCF 处理程序 (codex-send-hook.js)。',
    unknown: '无法验证发送权限。请使用所选配置文件打开 ChatGPT，然后重新检查。',
    open: '打开 ChatGPT 设置',
  },
  fr: {
    trusted: 'ChatGPT autorise l’envoi depuis ce profil.',
    review:
      'Pour envoyer des messages, ouvrez les hooks de ChatGPT et accordez votre confiance au hook NCF (codex-send-hook.js).',
    disabled:
      'Pour envoyer des messages, activez le hook NCF (codex-send-hook.js) dans les paramètres de hooks de ChatGPT.',
    unknown:
      'Impossible de vérifier l’autorisation d’envoi. Ouvrez ChatGPT avec le profil sélectionné et vérifiez à nouveau.',
    open: 'Ouvrir les paramètres de ChatGPT',
  },
  de: {
    trusted: 'ChatGPT erlaubt das Senden aus diesem Profil.',
    review:
      'Öffnen Sie zum Senden die Hooks in ChatGPT und wählen Sie für den NCF-Hook (codex-send-hook.js) „Vertrauen“.',
    disabled:
      'Aktivieren Sie zum Senden den NCF-Hook (codex-send-hook.js) unter ChatGPT → Einstellungen → Hooks.',
    unknown:
      'Die Sendeberechtigung konnte nicht geprüft werden. Öffnen Sie ChatGPT mit dem ausgewählten Profil und prüfen Sie erneut.',
    open: 'ChatGPT-Einstellungen öffnen',
  },
  it: {
    trusted: 'ChatGPT ha autorizzato l’invio da questo profilo.',
    review:
      'Per inviare messaggi, apri gli hook in ChatGPT e contrassegna come attendibile il gestore NCF (codex-send-hook.js).',
    disabled:
      'Per inviare messaggi, attiva il gestore NCF (codex-send-hook.js) nelle impostazioni degli hook di ChatGPT.',
    unknown:
      'Impossibile verificare il permesso di invio. Apri ChatGPT con il profilo selezionato e verifica di nuovo.',
    open: 'Apri le impostazioni di ChatGPT',
  },
  es: {
    trusted: 'ChatGPT permite enviar mensajes desde este perfil.',
    review:
      'Para enviar mensajes, abre los hooks de ChatGPT y marca como de confianza el controlador de NCF (codex-send-hook.js).',
    disabled:
      'Para enviar mensajes, habilita el controlador de NCF (codex-send-hook.js) en los ajustes de hooks de ChatGPT.',
    unknown:
      'No se pudo verificar el permiso de envío. Abre ChatGPT con el perfil seleccionado y vuelve a comprobarlo.',
    open: 'Abrir los ajustes de ChatGPT',
  },
  kk: {
    trusted: 'ChatGPT осы профильден хабар жіберуге рұқсат берді.',
    review:
      'Хабар жіберу үшін ChatGPT ішіндегі хуктарды ашып, NCF өңдегішін (codex-send-hook.js) сенімді деп белгілеңіз.',
    disabled:
      'Хабар жіберу үшін ChatGPT баптауларындағы хуктар бөлімінде NCF өңдегішін (codex-send-hook.js) қосыңыз.',
    unknown:
      'Жіберу рұқсатын тексеру мүмкін болмады. ChatGPT қолданбасын таңдалған профильмен ашып, қайта тексеріңіз.',
    open: 'ChatGPT баптауларын ашу',
  },
  ja: {
    trusted: 'ChatGPT でこのプロファイルからの送信が許可されています。',
    review:
      'メッセージを送信するには、ChatGPT の「フック」を開き、NCF ハンドラー (codex-send-hook.js) を信頼する設定にしてください。',
    disabled:
      'メッセージを送信するには、ChatGPT の設定にある「フック」で NCF ハンドラー (codex-send-hook.js) を有効にしてください。',
    unknown:
      '送信の許可を確認できませんでした。選択したプロファイルで ChatGPT を開き、もう一度確認してください。',
    open: 'ChatGPT の設定を開く',
  },
  'pt-BR': {
    trusted: 'O ChatGPT permitiu o envio por este perfil.',
    review:
      'Para enviar mensagens, abra os hooks no ChatGPT e marque o manipulador do NCF (codex-send-hook.js) como confiável.',
    disabled:
      'Para enviar mensagens, ative o manipulador do NCF (codex-send-hook.js) nas configurações de hooks do ChatGPT.',
    unknown:
      'Não foi possível verificar a permissão de envio. Abra o ChatGPT com o perfil selecionado e verifique novamente.',
    open: 'Abrir as configurações do ChatGPT',
  },
  ko: {
    trusted: 'ChatGPT에서 이 프로필의 메시지 전송을 허용했습니다.',
    review:
      '메시지를 보내려면 ChatGPT의 후크 설정을 열고 NCF 처리기(codex-send-hook.js)를 신뢰하도록 설정하세요.',
    disabled: '메시지를 보내려면 ChatGPT의 후크 설정에서 NCF 처리기(codex-send-hook.js)를 켜세요.',
    unknown: '전송 권한을 확인할 수 없습니다. 선택한 프로필로 ChatGPT를 열고 다시 확인하세요.',
    open: 'ChatGPT 설정 열기',
  },
  tr: {
    trusted: 'ChatGPT bu profilden ileti gönderilmesine izin verdi.',
    review:
      'İleti göndermek için ChatGPT ayarlarını açın ve NCF işleyicisi (codex-send-hook.js) için Güven’i seçin.',
    disabled:
      'İleti göndermek için ChatGPT’nin kanca ayarlarında NCF işleyicisini (codex-send-hook.js) etkinleştirin.',
    unknown: 'Gönderme izni doğrulanamadı. ChatGPT’yi seçili profille açıp yeniden kontrol edin.',
    open: 'ChatGPT ayarlarını aç',
  },
  pl: {
    trusted: 'ChatGPT zezwala na wysyłanie wiadomości z tego profilu.',
    review:
      'Aby wysyłać wiadomości, otwórz sekcję hooków w ChatGPT i oznacz procedurę NCF (codex-send-hook.js) jako zaufaną.',
    disabled:
      'Aby wysyłać wiadomości, włącz procedurę NCF (codex-send-hook.js) w ustawieniach hooków ChatGPT.',
    unknown:
      'Nie udało się sprawdzić uprawnienia do wysyłania. Otwórz ChatGPT z wybranym profilem i sprawdź ponownie.',
    open: 'Otwórz ustawienia ChatGPT',
  },
  nl: {
    trusted: 'ChatGPT staat verzenden vanuit dit profiel toe.',
    review:
      'Open de hooks in ChatGPT en kies Vertrouwen voor de NCF-handler (codex-send-hook.js) om berichten te kunnen verzenden.',
    disabled:
      'Schakel de NCF-handler (codex-send-hook.js) in bij de hookinstellingen van ChatGPT om berichten te kunnen verzenden.',
    unknown:
      'De verzendtoestemming kon niet worden gecontroleerd. Open ChatGPT met het geselecteerde profiel en controleer opnieuw.',
    open: 'ChatGPT-instellingen openen',
  },
  uk: {
    trusted: 'ChatGPT дозволив надсилати повідомлення з цього профілю.',
    review:
      'Щоб надсилати повідомлення, відкрийте «Хуки» в ChatGPT і натисніть «Довіряти» для обробника NCF (codex-send-hook.js).',
    disabled:
      'Щоб надсилати повідомлення, увімкніть обробник NCF (codex-send-hook.js) у налаштуваннях хуків ChatGPT.',
    unknown:
      'Не вдалося перевірити дозвіл на надсилання. Відкрийте ChatGPT із вибраним профілем і перевірте ще раз.',
    open: 'Відкрити налаштування ChatGPT',
  },
} satisfies Record<Locale, Record<CodexSendHookState | 'open', string>>;
