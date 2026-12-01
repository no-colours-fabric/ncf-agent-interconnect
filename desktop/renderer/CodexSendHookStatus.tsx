import { useEffect, useState } from 'react';
import { Alert, Button, Stack, Typography } from '@mui/material';
import { chatgptHookSettingsUrl, type CodexSendHookState } from '../shared/mcp-setup.js';
import type { Locale } from './i18n/index.js';
import { sendHookMessages } from './i18n/send-hook.js';
import { sessionDeliveryMessages } from './i18n/session-delivery.js';

export function CodexSendHookStatus({
  state,
  locale,
  refresh,
}: {
  state?: CodexSendHookState;
  locale: Locale;
  refresh: () => Promise<void>;
}) {
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    if (!state) return;
    const onFocus = () => {
      void refresh();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [state, refresh]);
  if (!state) return null;
  const copy = sendHookMessages[locale];
  if (state === 'trusted')
    return (
      <Typography variant="body2" role="status">
        {copy.trusted}
      </Typography>
    );
  return (
    <Alert
      severity={state === 'unknown' ? 'info' : 'warning'}
      data-testid="codex-send-permission"
      data-chatgpt-hook-warning=""
    >
      {copy[state]}
      <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap', mt: 1 }}>
        <Button
          component="a"
          href={chatgptHookSettingsUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          {copy.open}
        </Button>
        <Button
          disabled={checking}
          onClick={async () => {
            setChecking(true);
            try {
              await refresh();
            } finally {
              setChecking(false);
            }
          }}
        >
          {sessionDeliveryMessages[locale].checkStatus}
        </Button>
      </Stack>
    </Alert>
  );
}
