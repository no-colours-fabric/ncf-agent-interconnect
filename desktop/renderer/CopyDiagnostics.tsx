import React, { useState } from 'react';
import { Button, Stack, Typography } from '@mui/material';
import ContentCopyOutlined from '@mui/icons-material/ContentCopyOutlined';
import { t, type Locale } from './i18n/index.js';
import type { McpSetupInvoke } from '../shared/mcp-setup.js';

export function CopyDiagnostics({ invoke, locale }: { invoke: McpSetupInvoke; locale: Locale }) {
  const [state, setState] = useState<'idle' | 'busy' | 'success' | 'error'>('idle');
  const copy = async () => {
    setState('busy');
    try {
      const result = await invoke<{ copied: boolean }>('copyDiagnostics', {});
      setState(result.copied ? 'success' : 'error');
    } catch {
      setState('error');
    }
  };
  return (
    <Stack spacing={0.5} sx={{ mb: 2, alignItems: 'flex-start' }}>
      <Button
        type="button"
        variant="outlined"
        data-testid="copy-diagnostics"
        startIcon={<ContentCopyOutlined />}
        onClick={copy}
        disabled={state === 'busy'}
      >
        {t(locale, 'copyDiagnostics')}
      </Button>
      <Typography variant="body2" color="text.secondary">
        {t(locale, 'diagnosticPrivacy')}
      </Typography>
      <Typography
        role={state === 'error' ? 'alert' : 'status'}
        variant="body2"
        color={state === 'error' ? 'error' : 'text.primary'}
      >
        {state === 'success'
          ? t(locale, 'copied')
          : state === 'error'
            ? t(locale, 'diagnosticCopyFailed')
            : null}
      </Typography>
    </Stack>
  );
}
