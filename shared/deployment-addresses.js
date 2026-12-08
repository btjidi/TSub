export function normalizeManualAddresses(value = {}) {
  const ipv4 = String(value?.ipv4 || '').trim();
  const ipv6 = String(value?.ipv6 || '').trim().replace(/^\[([^\]]+)\]$/, '$1');
  if (ipv4 && (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(ipv4) || ipv4.split('.').some(part => Number(part) > 255))) throw new Error('manual_ipv4_invalid');
  if (ipv6) {
    try {
      if (!/^[0-9a-f:.]+$/i.test(ipv6) || !ipv6.includes(':')) throw new Error();
      return { ipv4, ipv6: new URL(`http://[${ipv6}]/`).hostname.slice(1, -1) };
    } catch { throw new Error('manual_ipv6_invalid'); }
  }
  return { ipv4, ipv6 };
}

export function normalizeAutoAddresses(value = {}) {
  return { ipv4: value?.ipv4 === true, ipv6: value?.ipv6 === true };
}

export function protocolAddresses(subscription) {
  const detected = subscription.resolvedAddresses || {};
  if (subscription.addressVersion !== 2 || subscription.addressMode !== 'manual') return detected;
  const automatic = normalizeAutoAddresses(subscription.autoAddresses);
  const manual = subscription.manualAddresses || {};
  return { ipv4: (automatic.ipv4 ? detected.ipv4 : manual.ipv4) || '', ipv6: (automatic.ipv6 ? detected.ipv6 : manual.ipv6) || '' };
}
