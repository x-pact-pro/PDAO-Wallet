import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Badge,
  Button,
  Heading,
  Inline,
  Link,
  SectionMessage,
  Spinner,
  Stack,
  Text,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const SLA_URL = 'https://pdaowallet.com/sla';
const SUPPORT_URL = 'https://pdaowallet.com/support';
const WALLET_URL = 'https://pdaowallet.com/';
const ANDROID_BUILD = '1.0.967';

const formatCheckedAt = (value) => {
  if (!value) return 'Not checked yet';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'Not checked yet'
    : `Last checked ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)}`;
};

const App = () => {
  const [status, setStatus] = useState(null);
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState('');

  const checkStatus = useCallback(async () => {
    if (checking) return;
    setChecking(true);
    setMessage('');
    try {
      const nextStatus = await invoke('checkWalletWebsite');
      setStatus(nextStatus);
      setMessage(nextStatus.state === 'reachable'
        ? 'The public PDAO Wallet website responded successfully.'
        : 'The website check did not receive a successful response.');
    } catch {
      setStatus({ state: 'unknown', checkedAt: new Date().toISOString() });
      setMessage('The website check could not be completed. Try again shortly.');
    } finally {
      setChecking(false);
    }
  }, [checking]);

  useEffect(() => { void checkStatus(); }, []);

  const statusLabel = status?.state === 'reachable'
    ? 'Website reachable'
    : status?.state === 'unavailable'
      ? 'Check unsuccessful'
      : 'Checking';
  const badgeAppearance = status?.state === 'reachable'
    ? 'added'
    : status?.state === 'unavailable'
      ? 'removed'
      : 'default';

  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Text>PDAO WALLET · SERVICE HUB</Text>
        <Heading size="large">PDAO Wallet in Jira</Heading>
        <Text>Wallet availability, service commitments, and support in one place.</Text>
      </Stack>

      <SectionMessage appearance={status?.state === 'unavailable' ? 'warning' : 'information'}>
        <Stack space="space.100">
          <Inline space="space.100" alignBlock="center">
            <Text><strong>{statusLabel}</strong></Text>
            <Badge appearance={badgeAppearance}>{statusLabel}</Badge>
          </Inline>
          <Text>{message || 'Checking the public PDAO Wallet website…'}</Text>
          <Text>{formatCheckedAt(status?.checkedAt)}</Text>
          {Number.isInteger(status?.httpStatus) && <Text>HTTP response: {status.httpStatus}</Text>}
          {checking && <Spinner size="small" />}
          <Button appearance="default" onClick={() => void checkStatus()} isDisabled={checking}>
            Check again
          </Button>
        </Stack>
      </SectionMessage>

      <SectionMessage appearance="information">
        <Stack space="space.100">
          <Heading size="small">Service level objective</Heading>
          <Text>99% monthly availability objective for PDAO-operated hosted websites and APIs.</Text>
          <Text>This page checks the public wallet website now; it is not a historical uptime report or a blockchain/provider health check.</Text>
          <Link href={SLA_URL}>Read the Service Level Agreement</Link>
        </Stack>
      </SectionMessage>

      <SectionMessage appearance="information">
        <Stack space="space.100">
          <Heading size="small">Latest Android testing build</Heading>
          <Inline space="space.100" alignBlock="center">
            <Badge appearance="primary">v{ANDROID_BUILD}</Badge>
            <Text>Google Play testing candidate · 27 December 2026</Text>
          </Inline>
          <Text>Open PDAO Wallet on pdaowallet.com for the current product and download options.</Text>
          <Link href={WALLET_URL}>Visit pdaowallet.com</Link>
        </Stack>
      </SectionMessage>

      <Stack space="space.100">
        <Heading size="small">PDAO Wallet resources</Heading>
        <Inline space="space.200" shouldWrap>
          <Link href={WALLET_URL}>Open PDAO Wallet</Link>
          <Link href={SUPPORT_URL}>Support center</Link>
          <Link href="mailto:support@privatedao.org">Email support</Link>
        </Inline>
        <Text>Self-custody wallet activity and blockchain transactions are not monitored or controlled by this Jira app.</Text>
      </Stack>
    </Stack>
  );
};

ForgeReconciler.render(<App />);
