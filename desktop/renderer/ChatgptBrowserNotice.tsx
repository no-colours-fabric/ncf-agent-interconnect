import { Alert, Typography } from '@mui/material';
import type { Locale } from './i18n/index.js';
import { sessionDeliveryMessages } from './i18n/session-delivery.js';

export function ChatgptBrowserNotice({
  locale,
  marginTop,
}: {
  locale: Locale;
  marginTop?: string;
}) {
  return (
    <Alert
      data-testid="chatgpt-browser-unavailable"
      severity="warning"
      sx={{ gridColumn: '1 / -1', marginTop, minWidth: 0, overflowWrap: 'anywhere' }}
    >
      <Typography variant="body2">{sessionDeliveryMessages[locale].browserUnavailable}</Typography>
    </Alert>
  );
}
