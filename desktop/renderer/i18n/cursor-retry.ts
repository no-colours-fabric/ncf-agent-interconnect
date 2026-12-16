import { cursorRetryExhausted, cursorRetryPending } from '../../shared/contracts.js';
import type { Locale } from './index.js';

const notices: Record<Locale, [string, string]> = {
  en: [cursorRetryPending, cursorRetryExhausted],
  ru: [
    'Cursor не подтвердил получение. Когда чат будет готов, NCF повторит доставку один раз.',
    'Cursor не подтвердил получение после повтора. Автоматических попыток больше не будет.',
  ],
  'zh-CN': [
    'Cursor 未确认接收。聊天就绪后，NCF 将重试一次。',
    '重试后 Cursor 仍未确认接收。已停止自动重试。',
  ],
  fr: [
    'Cursor n’a pas confirmé la réception. NCF réessaiera une fois dès que cette conversation sera prête.',
    'Cursor n’a pas confirmé la réception après le nouvel envoi. Les tentatives automatiques ont cessé.',
  ],
  de: [
    'Cursor hat den Empfang nicht bestätigt. Sobald dieser Chat bereit ist, versucht NCF die Zustellung noch einmal.',
    'Cursor hat den Empfang auch beim zweiten Versuch nicht bestätigt. Es folgen keine weiteren automatischen Versuche.',
  ],
  it: [
    'Cursor non ha confermato la ricezione. NCF riproverà una volta quando la chat sarà pronta.',
    'Cursor non ha confermato la ricezione dopo il secondo tentativo. Non ci saranno altri tentativi automatici.',
  ],
  es: [
    'Cursor no ha confirmado la recepción. NCF volverá a intentarlo una vez cuando este chat esté listo.',
    'Cursor no ha confirmado la recepción tras el segundo intento. No habrá más intentos automáticos.',
  ],
  kk: [
    'Cursor хабарды алғанын растамады. Чат дайын болғанда, NCF хабарды тағы бір рет жібереді.',
    'Cursor қайта жіберілген хабарды алғанын растамады. Хабар енді автоматты түрде жіберілмейді.',
  ],
  ja: [
    'Cursor から受信確認がありません。このチャットの準備ができ次第、NCF が一度だけ再送します。',
    '再送後も Cursor から受信確認がありません。自動再送を停止しました。',
  ],
  'pt-BR': [
    'O Cursor não confirmou o recebimento. O NCF tentará novamente uma vez quando este chat estiver pronto.',
    'O Cursor não confirmou o recebimento após o reenvio. Não haverá novas tentativas automáticas.',
  ],
  ko: [
    'Cursor에서 수신을 확인하지 않았습니다. 이 채팅이 준비되면 NCF에서 한 번 더 전송합니다.',
    '재전송 후에도 Cursor에서 수신을 확인하지 않았습니다. 자동 재전송을 중지했습니다.',
  ],
  tr: [
    'Cursor alındığını doğrulamadı. Bu sohbet hazır olduğunda NCF bir kez daha deneyecek.',
    'Cursor ikinci denemede de alındığını doğrulamadı. Otomatik denemeler durduruldu.',
  ],
  pl: [
    'Cursor nie potwierdził odbioru. Gdy ten czat będzie gotowy, NCF ponowi próbę jeden raz.',
    'Cursor nie potwierdził odbioru po ponowieniu próby. Nie będzie kolejnych automatycznych prób.',
  ],
  nl: [
    'Cursor heeft de ontvangst niet bevestigd. Zodra deze chat klaar is, probeert NCF het nog één keer.',
    'Cursor heeft de ontvangst na de tweede poging niet bevestigd. Er volgen geen automatische pogingen meer.',
  ],
  uk: [
    'Cursor не підтвердив отримання. Коли чат буде готовий, NCF повторить доставку один раз.',
    'Cursor не підтвердив отримання після повторної спроби. Автоматичних спроб більше не буде.',
  ],
};

export function deliveryError(locale: Locale, error: string): string {
  if (error === cursorRetryPending) return notices[locale][0];
  if (error === cursorRetryExhausted) return notices[locale][1];
  return error;
}
